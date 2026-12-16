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
import shlex
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid


ARCHIVE_TIMESTAMP_RE = re.compile(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar(?:\.gz)?(?:\.part\d+)?$")
SNAPSHOT_TIMESTAMP_RE = re.compile(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$")
LINUX_VIRTUAL_DIRS = {"/proc", "/sys", "/dev", "/run", "/lost+found"}

_ACTIVE_RCLONE_PROC = None
_KILL_REQUESTED = False


def _handle_term_signal(signum, _frame):
    global _KILL_REQUESTED
    _KILL_REQUESTED = True
    proc = _ACTIVE_RCLONE_PROC
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
    raise InterruptedError(f"Terminated by signal {signum}")


for _sig_name in ("SIGTERM", "SIGINT"):
    _sig = getattr(signal, _sig_name, None)
    if _sig is not None:
        try:
            signal.signal(_sig, _handle_term_signal)
        except ValueError:
            pass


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


def build_snapshot_folder_name(job_name, source_dirs, now=None):
    if now is None:
        now = datetime.datetime.now()
    safe_job = sanitize_segment(job_name, "Automated Backup")
    dir_label = format_dir_label(source_dirs)
    timestamp = now.strftime("%Y-%m-%d_%H-%M-%S")
    prefix = f"{safe_job} ({dir_label}) "
    folder_name = f"{prefix}{timestamp}"
    return folder_name, prefix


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


class _FixedSizeStream:
    """Wrap a file handle so tarfile always reads exact tarinfo.size bytes even if live file changes."""

    def __init__(self, fh, expected_size, path_label):
        self.fh = fh
        self.expected_size = expected_size
        self.remaining = expected_size
        self.path_label = path_label
        self.warned = False

    def read(self, n=-1):
        if self.remaining <= 0:
            return b""
        to_read = self.remaining if (n is None or n < 0) else min(n, self.remaining)
        data = self.fh.read(to_read)
        if len(data) < to_read:
            if not self.warned:
                self.warned = True
                log(f"Warning: live file shrank while archiving (zero-padding remainder): {self.path_label}", level="warn")
            pad_len = to_read - len(data)
            data = data + (b"\x00" * pad_len)
        self.remaining -= len(data)
        return data


def _safe_add_file(tar, file_abs, arc_name):
    """Add a single file/symlink to tar safely without failing on vanished live files."""
    try:
        tarinfo = tar.gettarinfo(file_abs, arcname=arc_name)
    except (FileNotFoundError, PermissionError, OSError) as exc:
        log(f"Warning: skipping vanished/unreadable file '{file_abs}': {exc}", level="warn")
        return False

    if tarinfo is None:
        return False

    if not tarinfo.isreg():
        try:
            tar.addfile(tarinfo)
            return True
        except (FileNotFoundError, PermissionError, OSError) as exc:
            log(f"Warning: skipping special file '{file_abs}': {exc}", level="warn")
            return False

    try:
        with open(file_abs, "rb") as fh:
            tarinfo.size = os.fstat(fh.fileno()).st_size
            stream = _FixedSizeStream(fh, tarinfo.size, file_abs)
            tar.addfile(tarinfo, fileobj=stream)
            return True
    except (FileNotFoundError, PermissionError, OSError) as exc:
        log(f"Warning: skipping vanished/unreadable file '{file_abs}': {exc}", level="warn")
        return False


def create_tar_archive(
    source_dirs,
    output_tar_path,
    archive_format,
    exclude_patterns,
    temp_dir_abs,
    arc_root_override=None,
):
    mode = "w:gz" if archive_format == "tar.gz" else "w"
    files_count = 0
    skipped_count = 0
    temp_dir_norm = os.path.normcase(os.path.abspath(temp_dir_abs))
    out_norm = os.path.normcase(os.path.abspath(output_tar_path))

    with tarfile.open(output_tar_path, mode) as tar:
        for src in source_dirs:
            src_abs = os.path.abspath(src)
            if not os.path.isdir(src_abs):
                raise FileNotFoundError(f"Source directory does not exist: {src_abs}")

            base_arc = arc_root_override if arc_root_override else to_archive_root_path(src_abs)
            log(f"Archiving directory: {src_abs} -> {base_arc}/")

            # Add root directory entry
            tar.add(src_abs, arcname=base_arc, recursive=False)

            def on_walk_error(walk_err):
                log(f"Warning accessing path during tar walk: {walk_err}", level="warn")

            for root, dirs, files in os.walk(src_abs, followlinks=False, onerror=on_walk_error):
                if _KILL_REQUESTED:
                    raise InterruptedError("Backup terminated by user")
                root_norm = os.path.normcase(os.path.abspath(root))
                if root_norm == temp_dir_norm or root_norm.startswith(temp_dir_norm + os.sep):
                    dirs[:] = []
                    continue
                if os.name != "nt" and root in LINUX_VIRTUAL_DIRS:
                    dirs[:] = []
                    continue

                rel_from_src = os.path.relpath(root, src_abs)
                rel_posix = "" if rel_from_src == "." else rel_from_src.replace("\\", "/")

                # Filter subdirectories in-place so excluded or vanished trees aren't traversed
                kept_dirs = []
                for d in dirs:
                    d_abs = os.path.join(root, d)
                    if os.name != "nt" and d_abs in LINUX_VIRTUAL_DIRS:
                        log(f"Skipping Linux virtual filesystem: {d_abs}", level="info")
                        continue
                    d_norm = os.path.normcase(os.path.abspath(d_abs))
                    if d_norm == temp_dir_norm:
                        continue
                    d_rel = f"{rel_posix}/{d}" if rel_posix else d
                    if should_exclude(d_rel, d, exclude_patterns):
                        continue
                    arc_dir = f"{base_arc}/{d_rel}"
                    try:
                        tar.add(d_abs, arcname=arc_dir, recursive=False)
                        kept_dirs.append(d)
                    except (FileNotFoundError, PermissionError, OSError) as exc:
                        skipped_count += 1
                        log(f"Warning: skipping vanished/unreadable directory '{d_abs}': {exc}", level="warn")
                dirs[:] = kept_dirs

                for f in files:
                    f_abs = os.path.join(root, f)
                    if os.path.normcase(os.path.abspath(f_abs)) == out_norm:
                        continue
                    f_rel = f"{rel_posix}/{f}" if rel_posix else f
                    if should_exclude(f_rel, f, exclude_patterns):
                        continue
                    arc_file = f"{base_arc}/{f_rel}"
                    if _safe_add_file(tar, f_abs, arc_file):
                        files_count += 1
                        if files_count % 500 == 0:
                            log(f"Archived {files_count} files so far...")
                    else:
                        skipped_count += 1

    size_bytes = os.path.getsize(output_tar_path)
    return files_count, size_bytes, skipped_count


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


def sanitize_rclone_line(line):
    """Strip bulky Google 429 HTML bodies so logs and error summaries stay readable."""
    if "<html>" in line.lower():
        prefix = re.split(r"<html\b", line, maxsplit=1, flags=re.IGNORECASE)[0].strip()
        if "429" in prefix or "automated queries" in line.lower():
            return f"{prefix} [Google anti-bot HTTP 429 HTML response omitted]"
        return f"{prefix} [HTML response omitted]"
    return line


def build_upload_flags(cfg):
    flags = [
        "--stats",
        "2s",
        "--stats-one-line",
        "--stats-log-level",
        "NOTICE",
        "--retries",
        str(cfg.get("rclone_retries") or "5"),
        "--low-level-retries",
        "10",
        "--retries-sleep",
        str(cfg.get("rclone_retries_sleep") or "30s"),
    ]

    remote_type = str(cfg.get("remote_type") or "").lower()
    if remote_type == "drive":
        chunk_size = str(cfg.get("rclone_drive_chunk_size") or "128M").strip()
        tps_limit = str(cfg.get("rclone_tps_limit") or "2").strip()
        tps_burst = str(cfg.get("rclone_tps_burst") or "2").strip()
        if chunk_size:
            flags.extend(["--drive-chunk-size", chunk_size])
        flags.extend(["--drive-pacer-min-sleep", "200ms"])
        if tps_limit and tps_limit != "0":
            flags.extend(["--tpslimit", tps_limit])
            if tps_burst and tps_burst != "0":
                flags.extend(["--tpslimit-burst", tps_burst])

    extra_raw = str(cfg.get("rclone_extra_args") or "").strip()
    if extra_raw:
        flags.extend(shlex.split(extra_raw))

    return flags


def run_rclone_upload(rclone_bin, rclone_config, local_path, remote_target, cfg=None):
    upload_flags = build_upload_flags(cfg or {})
    cmd = build_rclone_cmd(
        rclone_bin,
        rclone_config,
        [
            "copyto",
            local_path,
            remote_target,
            *upload_flags,
        ],
    )
    global _ACTIVE_RCLONE_PROC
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
        _ACTIVE_RCLONE_PROC = proc
        try:
            assert proc.stdout is not None
            for raw_line in proc.stdout:
                line = sanitize_rclone_line(raw_line.strip())
                if line:
                    output_lines.append(line)
                    log(f"[rclone] {line}")

            exit_code = proc.wait()
        finally:
            _ACTIVE_RCLONE_PROC = None
    if exit_code != 0:
        err_lines = [l for l in output_lines if "ERROR" in l or "Failed" in l]
        tail_src = err_lines[-3:] if err_lines else output_lines[-5:]
        tail = " | ".join(tail_src) if tail_src else f"exit code {exit_code}"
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


def create_loose_files_archive(file_paths, output_tar_path, archive_format, arc_root="_root_files"):
    mode = "w:gz" if archive_format == "tar.gz" else "w"
    files_count = 0
    skipped_count = 0
    with tarfile.open(output_tar_path, mode) as tar:
        for f_abs in file_paths:
            arc_file = f"{arc_root}/{os.path.basename(f_abs)}"
            if _safe_add_file(tar, f_abs, arc_file):
                files_count += 1
            else:
                skipped_count += 1
    return files_count, os.path.getsize(output_tar_path), skipped_count


def split_file_if_needed(local_path, max_part_size_mb):
    """Split local archive into .part001, .part002... if larger than max_part_size_mb."""
    if not max_part_size_mb or int(max_part_size_mb) <= 0:
        return [local_path], os.path.getsize(local_path)

    limit_bytes = int(max_part_size_mb) * 1024 * 1024
    total_size = os.path.getsize(local_path)
    if total_size <= limit_bytes:
        return [local_path], total_size

    part_paths = []
    chunk_buf = 8 * 1024 * 1024
    part_idx = 1

    log(f"Archive size ({total_size} bytes) exceeds {max_part_size_mb} MB limit; splitting into safe upload parts...")
    with open(local_path, "rb") as src_fh:
        while True:
            part_path = f"{local_path}.part{part_idx:03d}"
            written = 0
            with open(part_path, "wb") as dst_fh:
                while written < limit_bytes:
                    to_read = min(chunk_buf, limit_bytes - written)
                    data = src_fh.read(to_read)
                    if not data:
                        break
                    dst_fh.write(data)
                    written += len(data)
            if written == 0:
                if os.path.exists(part_path):
                    os.remove(part_path)
                break
            part_paths.append(part_path)
            part_idx += 1

    os.remove(local_path)
    log(f"Split into {len(part_paths)} part(s) (max {max_part_size_mb} MB each)")
    return part_paths, total_size


def join_remote_subpath(*parts):
    cleaned = [normalize_remote_dest(p) for p in parts if normalize_remote_dest(p)]
    return "/".join(cleaned)


def parse_timestamp_from_name(filename):
    m = re.search(r"(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:\.tar(?:\.gz)?(?:\.part\d+)?)?$", filename)
    if not m:
        return None
    try:
        return datetime.datetime.strptime(m.group(1), "%Y-%m-%d_%H-%M-%S")
    except ValueError:
        return None


def ensure_remote_folder(rclone_bin, rclone_config, remote_name, subpath):
    target = build_remote_target(remote_name, subpath)
    cmd = build_rclone_cmd(rclone_bin, rclone_config, ["mkdir", target])
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        err_text = sanitize_rclone_line(proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}")
        raise RuntimeError(f"Failed creating remote folder '{target}': {err_text}")
    return target


def purge_remote_folder(rclone_bin, rclone_config, remote_name, subpath):
    target = build_remote_target(remote_name, subpath)
    cmd = build_rclone_cmd(rclone_bin, rclone_config, ["purge", target])
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")


def enforce_retention(
    rclone_bin,
    rclone_config,
    remote_name,
    remote_dest,
    archive_prefix,
    just_uploaded_base,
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
    known_set.add(just_uploaded_base)

    # Group files by logical backup run (strips .partNNN if archive was split)
    groups = {}
    for item in items:
        if item.get("IsDir"):
            continue
        name = item.get("Name", "")
        base_name = re.sub(r"\.part\d+$", "", name)
        belongs_by_prefix = name.startswith(archive_prefix) and bool(ARCHIVE_TIMESTAMP_RE.search(name))
        belongs_by_history = base_name in known_set or name in known_set
        if belongs_by_prefix or belongs_by_history:
            if base_name not in groups:
                ts_from_name = parse_timestamp_from_name(base_name)
                groups[base_name] = {
                    "sort_key": (
                        1 if base_name == just_uploaded_base else 0,
                        ts_from_name.isoformat() if ts_from_name else str(item.get("ModTime") or ""),
                        base_name,
                    ),
                    "files": [],
                }
            groups[base_name]["files"].append(name)

    ordered = sorted(groups.items(), key=lambda kv: kv[1]["sort_key"])
    total = len(ordered)
    log(f"Retention check: found {total} backup(s) for this job; keep limit is {retention_count}.")

    if total <= retention_count:
        return []

    excess = total - retention_count
    candidates = [(base, meta["files"]) for base, meta in ordered if base != just_uploaded_base]
    to_delete = candidates[:excess]
    deleted = []

    for old_base, files_in_group in to_delete:
        for old_name in sorted(files_in_group):
            file_target = build_remote_target(remote_name, remote_dest, old_name)
            log(f"Deleting old backup beyond retention limit ({retention_count}): {old_name}")
            del_cmd = build_rclone_cmd(rclone_bin, rclone_config, ["deletefile", file_target])
            del_proc = subprocess.run(del_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
            if del_proc.returncode != 0:
                log(f"Warning: failed to delete old backup '{old_name}': {del_proc.stderr.strip()}", level="warn")
            else:
                deleted.append(old_name)

    return deleted


def enforce_snapshot_folder_retention(
    rclone_bin,
    rclone_config,
    remote_name,
    remote_dest,
    snapshot_prefix,
    just_uploaded_folder,
    retention_count,
    known_job_archives,
):
    if retention_count <= 0:
        log("Retention policy set to unlimited (0). Skipping old snapshot folder cleanup.")
        return []

    folder_target = build_remote_target(remote_name, remote_dest)
    cmd = build_rclone_cmd(rclone_bin, rclone_config, ["lsjson", folder_target, "--dirs-only"])
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"Failed listing remote snapshot folders for retention: {proc.stderr.strip()}")

    items = json.loads(proc.stdout or "[]")
    known_set = set(known_job_archives or [])
    known_set.add(just_uploaded_folder)

    matching = []
    for item in items:
        if not item.get("IsDir"):
            continue
        name = item.get("Name", "")
        belongs_by_prefix = name.startswith(snapshot_prefix) and bool(SNAPSHOT_TIMESTAMP_RE.search(name))
        belongs_by_history = name in known_set
        if belongs_by_prefix or belongs_by_history:
            ts_from_name = parse_timestamp_from_name(name)
            sort_key = (
                1 if name == just_uploaded_folder else 0,
                ts_from_name.isoformat() if ts_from_name else str(item.get("ModTime") or ""),
                name,
            )
            matching.append((sort_key, name))

    matching.sort(key=lambda x: x[0])
    total = len(matching)
    log(f"Snapshot retention check: found {total} snapshot folder(s) for this job; keep limit is {retention_count}.")

    if total <= retention_count:
        return []

    excess = total - retention_count
    candidates = [name for _, name in matching if name != just_uploaded_folder]
    to_delete = candidates[:excess]
    deleted = []

    for old_folder in to_delete:
        old_subpath = join_remote_subpath(remote_dest, old_folder)
        log(f"Deleting old snapshot folder beyond retention limit ({retention_count}): {old_folder}/")
        del_proc = purge_remote_folder(rclone_bin, rclone_config, remote_name, old_subpath)
        if del_proc.returncode != 0:
            log(f"Warning: failed to purge old snapshot '{old_folder}': {del_proc.stderr.strip()}", level="warn")
        else:
            deleted.append(old_folder)

    return deleted


def upload_parts_with_verification(
    cfg,
    part_paths,
    remote_name,
    remote_dest_subpath,
    cooldown_sec,
    is_drive,
    cleanup_dir=None,
):
    rclone_bin = cfg.get("rclone_bin", "rclone")
    rclone_config = cfg.get("rclone_config", "")
    total_parts = len(part_paths)

    for idx, local_part in enumerate(part_paths, start=1):
        part_name = os.path.basename(local_part)
        part_size = os.path.getsize(local_part)
        remote_target = build_remote_target(remote_name, remote_dest_subpath, part_name)

        emit(
            "stage",
            stage="uploading",
            message=f"Uploading {part_name} ({idx}/{total_parts}) to {remote_target}",
        )
        run_rclone_upload(rclone_bin, rclone_config, local_part, remote_target, cfg=cfg)

        emit("stage", stage="verifying", message=f"Verifying {part_name} on {remote_name}")
        verify_remote_upload(rclone_bin, rclone_config, remote_name, remote_dest_subpath, part_name, part_size)

        if os.path.exists(local_part):
            os.remove(local_part)

        if is_drive and cooldown_sec > 0 and idx < total_parts:
            log(f"Cooldown pause ({cooldown_sec}s) before next upload part...")
            time.sleep(cooldown_sec)


def execute_single_backup(cfg):
    source_dirs = cfg["source_dirs"]
    job_name = cfg.get("job_name", "Automated Backup")
    remote_name = cfg["remote_name"]
    remote_dest = cfg.get("remote_dest", "")
    archive_format = cfg.get("archive_format", "tar.gz")
    max_part_size_mb = int(cfg.get("max_part_size_mb", 0) or 0)
    exclude_patterns = cfg.get("exclude_patterns", [])
    retention_count = int(cfg.get("retention_count", 3))
    temp_dir = cfg.get("temp_dir") or tempfile.gettempdir()
    rclone_bin = cfg.get("rclone_bin", "rclone")
    rclone_config = cfg.get("rclone_config", "")
    known_job_archives = cfg.get("known_job_archives", [])
    cooldown_sec = int(cfg.get("rclone_part_cooldown_sec", 8) or 0)
    is_drive = str(cfg.get("remote_type") or "").lower() == "drive"

    os.makedirs(temp_dir, exist_ok=True)
    archive_name, archive_prefix = build_archive_filename(job_name, source_dirs, archive_format)
    staging_dir = cfg.get("staging_dir") or os.path.join(temp_dir, f"run_{uuid.uuid4().hex[:10]}")
    os.makedirs(staging_dir, exist_ok=True)
    local_tar_path = os.path.join(staging_dir, archive_name)
    remote_target = build_remote_target(remote_name, remote_dest, archive_name)

    files_count = 0
    archive_size_bytes = 0
    deleted_old_files = []

    try:
        emit("stage", stage="archiving", message=f"Creating archive {archive_name}")
        files_count, archive_size_bytes, skipped_count = create_tar_archive(
            source_dirs=source_dirs,
            output_tar_path=local_tar_path,
            archive_format=archive_format,
            exclude_patterns=exclude_patterns,
            temp_dir_abs=temp_dir,
        )
        skip_note = f", skipped {skipped_count} vanished/unreadable" if skipped_count else ""
        log(f"Archive created locally: {archive_name} ({files_count} files, {archive_size_bytes} bytes{skip_note})")

        part_paths, archive_size_bytes = split_file_if_needed(local_tar_path, max_part_size_mb)
        upload_parts_with_verification(
            cfg=cfg,
            part_paths=part_paths,
            remote_name=remote_name,
            remote_dest_subpath=remote_dest,
            cooldown_sec=cooldown_sec,
            is_drive=is_drive,
        )

        emit("stage", stage="retention", message=f"Checking retention policy (keep {retention_count})")
        deleted_old_files = enforce_retention(
            rclone_bin=rclone_bin,
            rclone_config=rclone_config,
            remote_name=remote_name,
            remote_dest=remote_dest,
            archive_prefix=archive_prefix,
            just_uploaded_base=archive_name,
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
        shutil_cleanup(staging_dir)


def shutil_cleanup(path_to_rm):
    try:
        if os.path.isdir(path_to_rm):
            for entry in os.listdir(path_to_rm):
                full = os.path.join(path_to_rm, entry)
                if os.path.isfile(full):
                    os.remove(full)
            os.rmdir(path_to_rm)
    except OSError as cleanup_err:
        log(f"Warning: temporary cleanup error: {cleanup_err}", level="warn")


def collect_snapshot_units(source_dirs, exclude_patterns, temp_dir_abs):
    """
    Discover 1-level-deep subfolders (e.g. Pterodactyl server UUIDs) inside each source directory.
    Does NOT recurse deeper to split inner folders like plugins/worlds.
    """
    units = []
    used_names = set()
    temp_dir_norm = os.path.normcase(os.path.abspath(temp_dir_abs))

    for src in source_dirs:
        src_abs = os.path.abspath(src)
        if not os.path.isdir(src_abs):
            raise FileNotFoundError(f"Source directory does not exist: {src_abs}")

        parent_label = sanitize_segment(pathlib.Path(src_abs).name or "root", "dir")
        loose_files = []

        entries = sorted(os.scandir(src_abs), key=lambda e: e.name.lower())
        for entry in entries:
            entry_abs = entry.path
            if os.name != "nt" and entry_abs in LINUX_VIRTUAL_DIRS:
                continue
            entry_norm = os.path.normcase(os.path.abspath(entry_abs))
            if entry_norm == temp_dir_norm or entry_norm.startswith(temp_dir_norm + os.sep):
                continue

            if entry.is_dir(follow_symlinks=False):
                if should_exclude(entry.name, entry.name, exclude_patterns):
                    continue
                unit_name = sanitize_segment(entry.name, "folder")
                if unit_name in used_names:
                    unit_name = sanitize_segment(f"{parent_label}_{entry.name}", "folder")
                used_names.add(unit_name)
                units.append({"kind": "dir", "name": unit_name, "path": entry_abs})
            else:
                if should_exclude(entry.name, entry.name, exclude_patterns):
                    continue
                loose_files.append(entry_abs)

        if loose_files:
            root_unit_name = "_root_files" if "_root_files" not in used_names else f"_root_files_{parent_label}"
            used_names.add(root_unit_name)
            units.append({"kind": "files", "name": root_unit_name, "files": loose_files})

    return units


def execute_snapshot_folders_backup(cfg):
    source_dirs = cfg["source_dirs"]
    job_name = cfg.get("job_name", "Automated Backup")
    remote_name = cfg["remote_name"]
    remote_dest = cfg.get("remote_dest", "")
    archive_format = cfg.get("archive_format", "tar.gz")
    max_part_size_mb = int(cfg.get("max_part_size_mb", 1200) or 1200)
    exclude_patterns = cfg.get("exclude_patterns", [])
    retention_count = int(cfg.get("retention_count", 3))
    temp_dir = cfg.get("temp_dir") or tempfile.gettempdir()
    rclone_bin = cfg.get("rclone_bin", "rclone")
    rclone_config = cfg.get("rclone_config", "")
    known_job_archives = cfg.get("known_job_archives", [])
    cooldown_sec = int(cfg.get("rclone_part_cooldown_sec", 8) or 0)
    is_drive = str(cfg.get("remote_type") or "").lower() == "drive"

    os.makedirs(temp_dir, exist_ok=True)
    snapshot_folder, snapshot_prefix = build_snapshot_folder_name(job_name, source_dirs)
    snapshot_remote_dest = join_remote_subpath(remote_dest, snapshot_folder)
    remote_snapshot_target = build_remote_target(remote_name, snapshot_remote_dest)
    staging_dir = cfg.get("staging_dir") or os.path.join(temp_dir, f"run_{uuid.uuid4().hex[:10]}")
    os.makedirs(staging_dir, exist_ok=True)

    ext = ".tar.gz" if archive_format == "tar.gz" else ".tar"
    total_files_count = 0
    total_size_bytes = 0
    deleted_old_folders = []
    uploaded_any = False
    folder_created = False

    try:
        units = collect_snapshot_units(source_dirs, exclude_patterns, temp_dir)
        if not units:
            raise RuntimeError("No subdirectories or files found inside selected source directories")

        emit("stage", stage="preparing", message=f"Creating snapshot folder on remote: {remote_snapshot_target}")
        ensure_remote_folder(rclone_bin, rclone_config, remote_name, snapshot_remote_dest)
        folder_created = True
        log(f"Created remote snapshot folder: {remote_snapshot_target} ({len(units)} item(s), max part size: {max_part_size_mb or 'unlimited'} MB)")

        for idx, unit in enumerate(units, start=1):
            unit_name = unit["name"]
            unit_tar_name = f"{unit_name}{ext}"
            local_tar_path = os.path.join(staging_dir, unit_tar_name)
            unit_remote_dest = join_remote_subpath(snapshot_remote_dest, unit_name)

            emit("stage", stage="archiving", message=f"[{idx}/{len(units)}] Archiving {unit_name} -> {unit_tar_name}")
            if unit["kind"] == "dir":
                u_files, u_bytes, u_skipped = create_tar_archive(
                    source_dirs=[unit["path"]],
                    output_tar_path=local_tar_path,
                    archive_format=archive_format,
                    exclude_patterns=exclude_patterns,
                    temp_dir_abs=temp_dir,
                    arc_root_override=unit_name,
                )
            else:
                u_files, u_bytes, u_skipped = create_loose_files_archive(
                    file_paths=unit["files"],
                    output_tar_path=local_tar_path,
                    archive_format=archive_format,
                    arc_root=unit_name,
                )

            skip_note = f", skipped {u_skipped} vanished/unreadable" if u_skipped else ""
            log(f"[{idx}/{len(units)}] {unit_tar_name}: {u_files} files, {u_bytes} bytes{skip_note}")
            total_files_count += u_files
            total_size_bytes += u_bytes

            part_paths, _ = split_file_if_needed(local_tar_path, max_part_size_mb)
            upload_parts_with_verification(
                cfg=cfg,
                part_paths=part_paths,
                remote_name=remote_name,
                remote_dest_subpath=unit_remote_dest,
                cooldown_sec=cooldown_sec,
                is_drive=is_drive,
            )
            uploaded_any = True

            # Upload small RESTORE instructions file when a folder was split into parts
            if len(part_paths) > 1:
                restore_txt = os.path.join(staging_dir, "RESTORE.txt")
                extract_flag = "-xzvf" if archive_format == "tar.gz" else "-xvf"
                with open(restore_txt, "w", encoding="utf-8") as rfh:
                    rfh.write(
                        f"Archive '{unit_tar_name}' was split into {len(part_paths)} parts.\n"
                        f"To restore on Ubuntu/Linux:\n"
                        f'  cat "{unit_tar_name}.part"* | tar {extract_flag} -\n'
                    )
                restore_target = build_remote_target(remote_name, unit_remote_dest, "RESTORE.txt")
                run_rclone_upload(rclone_bin, rclone_config, restore_txt, restore_target, cfg=cfg)
                os.remove(restore_txt)

            if is_drive and cooldown_sec > 0 and idx < len(units):
                log(f"Cooldown pause ({cooldown_sec}s) before next folder...")
                time.sleep(cooldown_sec)

        emit("stage", stage="retention", message=f"Checking snapshot folder retention (keep {retention_count})")
        deleted_old_folders = enforce_snapshot_folder_retention(
            rclone_bin=rclone_bin,
            rclone_config=rclone_config,
            remote_name=remote_name,
            remote_dest=remote_dest,
            snapshot_prefix=snapshot_prefix,
            just_uploaded_folder=snapshot_folder,
            retention_count=retention_count,
            known_job_archives=known_job_archives,
        )

        emit(
            "result",
            success=True,
            archive_name=snapshot_folder,
            remote_path=remote_snapshot_target,
            archive_size_bytes=total_size_bytes,
            files_count=total_files_count,
            deleted_old_files=deleted_old_folders,
            error=None,
        )
        return 0

    except Exception as exc:
        log(f"Snapshot backup failed: {exc}", level="error")
        if uploaded_any or folder_created:
            log(f"Cleaning up incomplete snapshot folder on remote: {snapshot_folder}", level="warn")
            purge_remote_folder(rclone_bin, rclone_config, remote_name, snapshot_remote_dest)
        emit(
            "result",
            success=False,
            archive_name=snapshot_folder,
            remote_path=remote_snapshot_target,
            archive_size_bytes=total_size_bytes,
            files_count=total_files_count,
            deleted_old_files=[],
            error=str(exc),
        )
        return 1

    finally:
        emit("stage", stage="cleanup", message="Cleaning up temporary local staging folder")
        shutil_cleanup(staging_dir)


def execute_backup(cfg):
    if cfg.get("backup_mode") == "single":
        return execute_single_backup(cfg)
    return execute_snapshot_folders_backup(cfg)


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
