import datetime
import json
import os
import shutil
import stat
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "worker")))
import backup_worker


def create_fake_rclone(bin_dir, remote_root, fail_upload=False):
    """
    Creates a fake `rclone` Python-backed CLI script usable on both Windows and Linux
    that stores uploaded files in `remote_root` and implements copyto, lsjson, deletefile.
    """
    helper_py = os.path.join(bin_dir, "fake_rclone.py")
    with open(helper_py, "w", encoding="utf-8") as fh:
        fh.write(
            f'''import json, os, shutil, sys
REMOTE_ROOT = {remote_root!r}
FAIL_UPLOAD = {fail_upload!r}

args = sys.argv[1:]
while args and args[0] == "--config":
    args = args[2:]

cmd = args[0] if args else ""

def resolve_target(target):
    if ":" in target:
        _, subpath = target.split(":", 1)
    else:
        subpath = target
    subpath = subpath.strip("/")
    return os.path.join(REMOTE_ROOT, *subpath.split("/")) if subpath else REMOTE_ROOT

if cmd == "copyto":
    if FAIL_UPLOAD:
        sys.stderr.write("Simulated upload failure\\n")
        sys.exit(1)
    src = args[1]
    dst = resolve_target(args[2])
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)
    print("Transferred: 100%")
    sys.exit(0)

elif cmd == "lsjson":
    target = resolve_target(args[1])
    files_only = "--files-only" in args
    items = []
    if os.path.isfile(target):
        st = os.stat(target)
        items.append({{
            "Name": os.path.basename(target),
            "Path": os.path.basename(target),
            "Size": st.st_size,
            "IsDir": False,
            "ModTime": "2026-12-14T10:00:00Z",
        }})
    elif os.path.isdir(target):
        for entry in sorted(os.listdir(target)):
            full = os.path.join(target, entry)
            is_dir = os.path.isdir(full)
            if files_only and is_dir:
                continue
            st = os.stat(full)
            items.append({{
                "Name": entry,
                "Path": entry,
                "Size": 0 if is_dir else st.st_size,
                "IsDir": is_dir,
                "ModTime": "2026-12-14T10:00:00Z",
            }})
    print(json.dumps(items))
    sys.exit(0)

elif cmd == "deletefile":
    target = resolve_target(args[1])
    if os.path.isfile(target):
        os.remove(target)
        sys.exit(0)
    sys.stderr.write("File not found\\n")
    sys.exit(1)

sys.exit(0)
'''
        )

    if os.name == "nt":
        wrapper = os.path.join(bin_dir, "rclone.cmd")
        with open(wrapper, "w", encoding="utf-8") as fh:
            fh.write(f'@echo off\r\n"{sys.executable}" "{helper_py}" %*\r\n')
        return wrapper
    else:
        wrapper = os.path.join(bin_dir, "rclone")
        with open(wrapper, "w", encoding="utf-8") as fh:
            fh.write(f'#!/usr/bin/env bash\nexec "{sys.executable}" "{helper_py}" "$@"\n')
        os.chmod(wrapper, os.stat(wrapper).st_mode | stat.S_IEXEC)
        return wrapper


class BackupWorkerTests(unittest.TestCase):
    def setUp(self):
        self.test_root = tempfile.mkdtemp(prefix="rbp_py_test_")
        self.src_dir = os.path.join(self.test_root, "mysite")
        self.remote_root = os.path.join(self.test_root, "remote_storage")
        self.temp_dir = os.path.join(self.test_root, "tmp_stage")
        self.bin_dir = os.path.join(self.test_root, "bin")

        os.makedirs(os.path.join(self.src_dir, "sub"), exist_ok=True)
        os.makedirs(os.path.join(self.src_dir, "node_modules", "pkg"), exist_ok=True)
        os.makedirs(self.remote_root, exist_ok=True)
        os.makedirs(self.temp_dir, exist_ok=True)
        os.makedirs(self.bin_dir, exist_ok=True)

        with open(os.path.join(self.src_dir, "index.html"), "w", encoding="utf-8") as f:
            f.write("<h1>Hello Backup</h1>")
        with open(os.path.join(self.src_dir, "sub", "data.txt"), "w", encoding="utf-8") as f:
            f.write("important data")
        with open(os.path.join(self.src_dir, "app.log"), "w", encoding="utf-8") as f:
            f.write("ignore me")
        with open(os.path.join(self.src_dir, "node_modules", "pkg", "a.js"), "w", encoding="utf-8") as f:
            f.write("ignore module")

    def tearDown(self):
        shutil.rmtree(self.test_root, ignore_errors=True)

    def test_archive_filename_format(self):
        fixed_dt = datetime.datetime(2026, 12, 14, 22, 45, 5)
        name_gz, prefix = backup_worker.build_archive_filename(
            "Automated Backup", [self.src_dir], "tar.gz", now=fixed_dt
        )
        self.assertEqual(name_gz, "Automated Backup (mysite) 2026-12-14_22-45-05.tar.gz")
        self.assertEqual(prefix, "Automated Backup (mysite) ")

        name_tar, _ = backup_worker.build_archive_filename(
            "Automated Backup", [self.src_dir, "/var/www/api"], "tar", now=fixed_dt
        )
        self.assertEqual(name_tar, "Automated Backup (mysite, api) 2026-12-14_22-45-05.tar")

    def test_tar_creation_excludes_and_retention_after_upload(self):
        rclone_bin = create_fake_rclone(self.bin_dir, self.remote_root, fail_upload=False)

        # Pre-seed 3 older archives in remote destination
        dest_folder = os.path.join(self.remote_root, "backups", "web")
        os.makedirs(dest_folder, exist_ok=True)
        old_names = [
            "Automated Backup (mysite) 2026-12-10_01-00-00.tar",
            "Automated Backup (mysite) 2026-12-11_01-00-00.tar",
            "Automated Backup (mysite) 2026-12-12_01-00-00.tar",
            "Unrelated Other File.tar",
        ]
        for fname in old_names:
            with open(os.path.join(dest_folder, fname), "wb") as fh:
                fh.write(b"old-backup-content")

        cfg = {
            "job_id": 1,
            "job_name": "Automated Backup",
            "remote_name": "gdrive",
            "remote_dest": "backups/web",
            "source_dirs": [self.src_dir],
            "archive_format": "tar",
            "exclude_patterns": ["node_modules/**", "*.log"],
            "retention_count": 3,
            "temp_dir": self.temp_dir,
            "rclone_bin": rclone_bin,
            "rclone_config": "",
            "known_job_archives": old_names[:3],
        }

        rc = backup_worker.execute_backup(cfg)
        self.assertEqual(rc, 0)

        remaining = sorted(os.listdir(dest_folder))
        # Unrelated file must still exist, plus 3 latest backups (2026-12-10 should be deleted!)
        self.assertIn("Unrelated Other File.tar", remaining)
        self.assertNotIn("Automated Backup (mysite) 2026-12-10_01-00-00.tar", remaining)
        self.assertIn("Automated Backup (mysite) 2026-12-11_01-00-00.tar", remaining)
        self.assertIn("Automated Backup (mysite) 2026-12-12_01-00-00.tar", remaining)

        job_archives = [f for f in remaining if f.startswith("Automated Backup (mysite) ")]
        self.assertEqual(len(job_archives), 3)

        # Verify the newly uploaded tar contains expected files and excluded patterns are omitted
        newest = sorted(job_archives)[-1]
        with tarfile.open(os.path.join(dest_folder, newest), "r") as tf:
            names = tf.getnames()
        self.assertTrue(any(n.endswith("mysite/index.html") for n in names))
        self.assertTrue(any(n.endswith("mysite/sub/data.txt") for n in names))
        self.assertFalse(any("app.log" in n for n in names))
        self.assertFalse(any("node_modules" in n for n in names))

        # Verify staging temp dir is clean
        self.assertEqual(os.listdir(self.temp_dir), [])

    def test_failed_upload_never_deletes_old_backups(self):
        rclone_bin = create_fake_rclone(self.bin_dir, self.remote_root, fail_upload=True)
        dest_folder = os.path.join(self.remote_root, "backups")
        os.makedirs(dest_folder, exist_ok=True)
        existing = [
            "Automated Backup (mysite) 2026-12-10_01-00-00.tar.gz",
            "Automated Backup (mysite) 2026-12-11_01-00-00.tar.gz",
            "Automated Backup (mysite) 2026-12-12_01-00-00.tar.gz",
        ]
        for fname in existing:
            with open(os.path.join(dest_folder, fname), "wb") as fh:
                fh.write(b"keep-me")

        cfg = {
            "job_id": 2,
            "job_name": "Automated Backup",
            "remote_name": "s3",
            "remote_dest": "backups",
            "source_dirs": [self.src_dir],
            "archive_format": "tar.gz",
            "exclude_patterns": [],
            "retention_count": 2,  # Even if retention is lower, failure MUST NOT delete!
            "temp_dir": self.temp_dir,
            "rclone_bin": rclone_bin,
            "rclone_config": "",
            "known_job_archives": existing,
        }

        rc = backup_worker.execute_backup(cfg)
        self.assertEqual(rc, 1)

        remaining = sorted(os.listdir(dest_folder))
        self.assertEqual(remaining, sorted(existing))
        self.assertEqual(os.listdir(self.temp_dir), [])


if __name__ == "__main__":
    unittest.main()
