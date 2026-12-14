#!/usr/bin/env python3
"""
Automated rclone Backup Worker
Creates a .tar / .tar.gz archive named `<JobName> (<Directories>) <YYYY-MM-DD_HH-MM-SS>.tar(.gz)`,
uploads it via rclone, verifies the remote file, and ONLY THEN enforces retention cleanup.
"""

import argparse
import datetime
import fnmatch
import json
import os
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile
import uuid


ARCHIVE_TIMESTAMP_RE = re.compile(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar(?:\.gz)?$")


def emit(event_type, **payload):
    data = {"event": event_type, "ts": datetime.datetime.now().isoformat(), **payload}
    sys.stdout.write(json.dumps(data, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message, level="info"):
    emit("log", level=level, message=message)


def sanitize_segment(text, fallback="Backup"):
    if not text:
        return fallback
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "-", str(text)).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned or fallback


def format_dir_label(source_dirs):
    names = []
    for raw in source_dirs:
        p = pathlib.Path(raw)
        name = p.name
        if not name:
            # Root path like "/" or "C:\"
            drive = p.drive.replace(":", "").replace("\\", "")
            name = drive if drive else "root"
        names.append(sanitize_segment(name, "dir"))

    if not names:
        return "dir"
    if len(names) == 1:
        label = names[0]
    elif len(names) == 2:
        label = f"{names[0]}, {names[1]}"
    else:
        label = f"{names[0]}, {names[1]}, +{len(names) - 2} more"

    if len(label) > 80:
        label = label[:77].rstrip() + "..."
    return label


def build_archive_filename(job_name, source_dirs, archive_format, now=None):
    if now is None:
        now = datetime.datetime.now()
    safe_job = sanitize_segment(job_name, "Automated Backup")
    dir_label = format_dir_label(source_dirs)
    timestamp = now.strftime("%Y-%m-%d_%H-%M-%S")
    ext = ".tar.gz" if archive_format == "tar.gz" else ".tar"
    prefix = f"{safe_job} ({dir_label}) "
    filename = f"{prefix}{timestamp}{ext}"
    return filename, prefix


def should_exclude(rel_path_posix, name, patterns):
    if not patterns:
        return False
    for raw_pat in patterns:
        pat = str(raw_pat).strip().replace("\\", "/")
        if not pat:
            continue
        # Match full relative path, basename, or directory prefix pattern like node_modules/**
        if fnmatch.fnmatch(rel_path_posix, pat) or fnmatch.fnmatch(name, pat):
            return True
        if pat.endswith("/**"):
            dir_prefix = pat[:-3].rstrip("/")
            if rel_path_posix == dir_prefix or rel_path_posix.startswith(dir_prefix + "/"):
                return True
        parts = rel_path_posix.split("/")
        if any(fnmatch.fnmatch(part, pat) for part in parts):
            return True
    return False


def to_archive_root_path(abs_path):
    """Strip leading slash or Windows drive colon so archive extracts cleanly."""
    p = pathlib.PurePath(abs_path)
    if p.drive:
        drive_clean = p.drive.rstrip(":\\/")
        rest = p.as_posix().split(":", 1)[-1].lstrip("/")
        return f"{drive_clean}/{rest}" if rest else drive_clean
    return p.as_posix().lstrip("/") or "root"


def create_tar_archive(source_dirs, output_tar_path, archive_format, exclude_patterns, temp_dir_abs):
    mode = "w:gz" if archive_format == "tar.gz" else "w"
    files_count = 0
    temp_dir_norm = os.path.normcase(os.path.abspath(temp_dir_abs))
    out_norm = os.path.normcase(os.path.abspath(output_tar_path))

    with tarfile.open(output_tar_path, mode) as tar:
        for src in source_dirs:
            src_abs = os.path.abspath(src)
            if not os.path.isdir(src_abs):
                raise FileNotFoundError(f"Source directory does not exist: {src_abs}")

            base_arc = to_archive_root_path(src_abs)
            log(f"Archiving directory: {src_abs} -> {base_arc}/")

            # Add root directory entry
            tar.add(src_abs, arcname=base_arc, recursive=False)

            def on_walk_error(walk_err):
                log(f"Warning accessing path during tar walk: {walk_err}", level="warn")

            for root, dirs, files in os.walk(src_abs, followlinks=False, onerror=on_walk_error):
                root_norm = os.path.normcase(os.path.abspath(root))
                if root_norm == temp_dir_norm or root_norm.startswith(temp_dir_norm + os.sep):
                    dirs[:] = []
                    continue

                rel_from_src = os.path.relpath(root, src_abs)
                rel_posix = "" if rel_from_src == "." else rel_from_src.replace("\\", "/")

                # Filter subdirectories in-place so excluded trees aren't traversed
                kept_dirs = []
                for d in dirs:
                    d_abs = os.path.join(root, d)
                    d_norm = os.path.normcase(os.path.abspath(d_abs))
                    if d_norm == temp_dir_norm:
                        continue
                    d_rel = f"{rel_posix}/{d}" if rel_posix else d
                    if should_exclude(d_rel, d, exclude_patterns):
                        continue
                    kept_dirs.append(d)
                    arc_dir = f"{base_arc}/{d_rel}"
                    tar.add(d_abs, arcname=arc_dir, recursive=False)
                dirs[:] = kept_dirs

                for f in files:
                    f_abs = os.path.join(root, f)
                    if os.path.normcase(os.path.abspath(f_abs)) == out_norm:
                        continue
                    f_rel = f"{rel_posix}/{f}" if rel_posix else f
                    if should_exclude(f_rel, f, exclude_patterns):
                        continue
                    arc_file = f"{base_arc}/{f_rel}"
                    tar.add(f_abs, arcname=arc_file, recursive=False)
                    files_count += 1
                    if files_count % 500 == 0:
                        log(f"Archived {files_count} files so far...")

    size_bytes = os.path.getsize(output_tar_path)
    return files_count, size_bytes


def build_rclone_cmd(rclone_bin, rclone_config, args):
    cmd = [rclone_bin]
    if rclone_config:
        cmd.extend(["--config", rclone_config])
    cmd.extend(args)
    return cmd


def normalize_remote_dest(remote_dest):
    if not remote_dest:
        return ""
    return str(remote_dest).replace("\\", "/").strip().strip("/")


def build_remote_target(remote_name, remote_dest, filename=""):
    clean_dest = normalize_remote_dest(remote_dest)
    parts = [p for p in [clean_dest, filename] if p]
    if parts:
        return f"{remote_name}:{'/'.join(parts)}"
    return f"{remote_name}:"


def run_rclone_upload(rclone_bin, rclone_config, local_path, remote_target):
    cmd = build_rclone_cmd(
        rclone_bin,
        rclone_config,
        [
            "copyto",
            local_path,
            remote_target,
            "--stats",
            "2s",
            "--stats-one-line",
            "--stats-log-level",
            "NOTICE",
        ],
    )
    log(f"Running rclone upload to {remote_target}")
    output_lines = []
    with subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    ) as proc:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if line:
                output_lines.append(line)
                log(f"[rclone] {line}")

        exit_code = proc.wait()
    if exit_code != 0:
        tail = " | ".join(output_lines[-5:]) if output_lines else f"exit code {exit_code}"
        raise RuntimeError(f"rclone upload failed (exit {exit_code}): {tail}")


def verify_remote_upload(rclone_bin, rclone_config, remote_name, remote_dest, expected_name, expected_size):
    remote_target = build_remote_target(remote_name, remote_dest, expected_name)
    cmd = build_rclone_cmd(rclone_bin, rclone_config, ["lsjson", remote_target])
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")

    items = []
    if proc.returncode == 0:
        try:
            items = json.loads(proc.stdout or "[]")
        except json.JSONDecodeError:
            items = []

    matched = [i for i in items if i.get("Name") == expected_name and not i.get("IsDir")]

    if not matched:
        folder_target = build_remote_target(remote_name, remote_dest)
        folder_cmd = build_rclone_cmd(rclone_bin, rclone_config, ["lsjson", folder_target, "--files-only"])
        folder_proc = subprocess.run(folder_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if folder_proc.returncode != 0:
            err_msg = folder_proc.stderr.strip() or proc.stderr.strip() or "lsjson failed"
            raise RuntimeError(f"Upload verification failed: {err_msg}")
        try:
            folder_items = json.loads(folder_proc.stdout or "[]")
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Invalid lsjson output during verification: {exc}")
        matched = [i for i in folder_items if i.get("Name") == expected_name and not i.get("IsDir")]

    if not matched:
        raise RuntimeError(f"Uploaded file '{expected_name}' was not found on remote after upload")

    remote_size = int(matched[0].get("Size", -1))
    if expected_size > 0 and remote_size == 0:
        raise RuntimeError(f"Uploaded file '{expected_name}' has 0 bytes on remote")

    log(f"Verified remote upload: {expected_name} ({remote_size} bytes)")


def parse_timestamp_from_name(filename):
    m = re.search(r"(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})\.tar(?:\.gz)?$", filename)
    if not m:
        return None
    try:
        return datetime.datetime.strptime(m.group(1), "%Y-%m-%d_%H-%M-%S")
    except ValueError:
        return None


def enforce_retention(
    rclone_bin,
    rclone_config,
    remote_name,
    remote_dest,
    archive_prefix,
    just_uploaded_name,
    retention_count,
    known_job_archives,
):
    if retention_count <= 0:
        log("Retention policy set to unlimited (0). Skipping old backup cleanup.")
        return []

    folder_target = build_remote_target(remote_name, remote_dest)
    cmd = build_rclone_cmd(rclone_bin, rclone_config, ["lsjson", folder_target, "--files-only"])
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"Failed listing remote files for retention: {proc.stderr.strip()}")

    items = json.loads(proc.stdout or "[]")
    known_set = set(known_job_archives or [])
    known_set.add(just_uploaded_name)

    matching = []
    for item in items:
        if item.get("IsDir"):
            continue
        name = item.get("Name", "")
        belongs_by_prefix = name.startswith(archive_prefix) and bool(ARCHIVE_TIMESTAMP_RE.search(name))
        belongs_by_history = name in known_set
        if belongs_by_prefix or belongs_by_history:
            ts_from_name = parse_timestamp_from_name(name)
            sort_key = (
                1 if name == just_uploaded_name else 0,
                ts_from_name.isoformat() if ts_from_name else str(item.get("ModTime") or ""),
                name,
            )
            matching.append((sort_key, name))

    matching.sort(key=lambda x: x[0])
    total = len(matching)
    log(f"Retention check: found {total} backup(s) for this job; keep limit is {retention_count}.")

    if total <= retention_count:
        return []

    excess = total - retention_count
    candidates = [name for _, name in matching if name != just_uploaded_name]
    to_delete = candidates[:excess]
    deleted = []

    for old_name in to_delete:
        file_target = build_remote_target(remote_name, remote_dest, old_name)
        log(f"Deleting old backup beyond retention limit ({retention_count}): {old_name}")
        del_cmd = build_rclone_cmd(rclone_bin, rclone_config, ["deletefile", file_target])
        del_proc = subprocess.run(del_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if del_proc.returncode != 0:
            log(f"Warning: failed to delete old backup '{old_name}': {del_proc.stderr.strip()}", level="warn")
        else:
            deleted.append(old_name)

    return deleted


def execute_backup(cfg):
    source_dirs = cfg["source_dirs"]
    job_name = cfg.get("job_name", "Automated Backup")
    remote_name = cfg["remote_name"]
    remote_dest = cfg.get("remote_dest", "")
    archive_format = cfg.get("archive_format", "tar.gz")
    exclude_patterns = cfg.get("exclude_patterns", [])
    retention_count = int(cfg.get("retention_count", 3))
    temp_dir = cfg.get("temp_dir") or tempfile.gettempdir()
    rclone_bin = cfg.get("rclone_bin", "rclone")
    rclone_config = cfg.get("rclone_config", "")
    known_job_archives = cfg.get("known_job_archives", [])

    os.makedirs(temp_dir, exist_ok=True)
    archive_name, archive_prefix = build_archive_filename(job_name, source_dirs, archive_format)
    staging_dir = os.path.join(temp_dir, f"run_{uuid.uuid4().hex[:10]}")
    os.makedirs(staging_dir, exist_ok=True)
    local_tar_path = os.path.join(staging_dir, archive_name)

    remote_target = build_remote_target(remote_name, remote_dest, archive_name)
    files_count = 0
    archive_size_bytes = 0
    deleted_old_files = []

    try:
        emit("stage", stage="archiving", message=f"Creating archive {archive_name}")
        files_count, archive_size_bytes = create_tar_archive(
            source_dirs=source_dirs,
            output_tar_path=local_tar_path,
            archive_format=archive_format,
            exclude_patterns=exclude_patterns,
            temp_dir_abs=temp_dir,
        )
        log(f"Archive created locally: {archive_name} ({files_count} files, {archive_size_bytes} bytes)")

        emit("stage", stage="uploading", message=f"Uploading {archive_name} to {remote_target}")
        run_rclone_upload(rclone_bin, rclone_config, local_tar_path, remote_target)

        emit("stage", stage="verifying", message=f"Verifying {archive_name} on {remote_name}")
        verify_remote_upload(rclone_bin, rclone_config, remote_name, remote_dest, archive_name, archive_size_bytes)

        emit("stage", stage="retention", message=f"Checking retention policy (keep {retention_count})")
        deleted_old_files = enforce_retention(
            rclone_bin=rclone_bin,
            rclone_config=rclone_config,
            remote_name=remote_name,
            remote_dest=remote_dest,
            archive_prefix=archive_prefix,
            just_uploaded_name=archive_name,
            retention_count=retention_count,
            known_job_archives=known_job_archives,
        )

        emit(
            "result",
            success=True,
            archive_name=archive_name,
            remote_path=remote_target,
            archive_size_bytes=archive_size_bytes,
            files_count=files_count,
            deleted_old_files=deleted_old_files,
            error=None,
        )
        return 0

    except Exception as exc:
        log(f"Backup failed: {exc}", level="error")
        emit(
            "result",
            success=False,
            archive_name=archive_name,
            remote_path=remote_target,
            archive_size_bytes=archive_size_bytes,
            files_count=files_count,
            deleted_old_files=[],
            error=str(exc),
        )
        return 1

    finally:
        emit("stage", stage="cleanup", message="Cleaning up temporary local archive")
        try:
            if os.path.exists(local_tar_path):
                os.remove(local_tar_path)
            if os.path.isdir(staging_dir):
                os.rmdir(staging_dir)
        except OSError as cleanup_err:
            log(f"Warning: temporary cleanup error: {cleanup_err}", level="warn")


def main():
    parser = argparse.ArgumentParser(description="rclone automated tar backup worker")
    parser.add_argument("--config-file", help="Path to JSON config file (reads stdin if omitted)")
    args = parser.parse_args()

    if args.config_file:
        with open(args.config_file, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
    else:
        raw = sys.stdin.read()
        if not raw.strip():
            emit("result", success=False, error="No JSON configuration provided on stdin")
            return 2
        cfg = json.loads(raw)

    return execute_backup(cfg)


if __name__ == "__main__":
    sys.exit(main())
