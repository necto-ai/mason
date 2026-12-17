// One round trip over Pi. Pin each directory and reject symlinks, special files, and hard links.
// This constrains Mason's own I/O, not the agent's general-purpose workspace tools.
export const MEMORY_DEVICE_SCRIPT = String.raw`
import base64, errno, itertools, json, os, re, secrets, stat, sys
mode, path, *args = sys.argv[1:]
ROUTINE_SCRIPT_MAX_BYTES = 32768
SKILL_NAME_MAX_CHARS = 64
RAW_EXCERPT_MAX_BYTES = 4 * 1024 * 1024
LOG_FILE_MAX_BYTES = 16 * 1024 * 1024
FLUSH_MARKER_FILE_MAX_BYTES = 1024 * 1024
FLUSH_MARKER_SCAN_FILES = 512

def directory(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
            os.fsync(parent)
        except FileExistsError: pass
    return os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)

def write_atomic(directory, name, text):
    data = text.encode('utf-8')
    temp = '.mason-flush-' + secrets.token_hex(16)
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory), 'wb', buffering=0) as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    try:
        os.replace(temp, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try: os.unlink(temp, dir_fd=directory)
        except FileNotFoundError: pass

def read(parent, name, limit, cap=None, skip=False):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return None
    except OSError as e:
        if skip and e.errno in (errno.ELOOP, errno.EACCES): return None
        raise
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or (cap is not None and info.st_size > cap):
            if skip: return None
            raise ValueError('unsafe or oversized file')
        with os.fdopen(fd, 'rb', buffering=0, closefd=False) as file:
            data = file.read(limit)
        # Never pass a partial UTF-8 codepoint in a bounded profile or frontmatter read.
        try: text = data.decode('utf-8-sig' if skip else 'utf-8')
        except UnicodeDecodeError as e:
            if not skip: raise
            if e.reason != 'unexpected end of data' or len(data) != limit: return None
            text = data[:e.start].decode('utf-8')
        return text, info.st_mtime_ns
    finally: os.close(fd)

try:
    root = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
except FileNotFoundError:
    if mode in ('prompt', 'issues'): print('null'); sys.exit(0)
    raise
if mode == 'probe': sys.exit(0)
if mode == 'routine':
    name = args[0]
    try: script = read(directory(root, 'routines'), name + '.sh', ROUTINE_SCRIPT_MAX_BYTES, ROUTINE_SCRIPT_MAX_BYTES)
    except FileNotFoundError: script = None
    if not script: print('__mason_routine_missing__'); sys.exit(0)
    os.execlp('bash', 'bash', '-c', script[0], name, args[1])
elif mode == 'check-routine':
    try: script = read(directory(root, 'routines'), args[0] + '.sh', ROUTINE_SCRIPT_MAX_BYTES, ROUTINE_SCRIPT_MAX_BYTES)
    except (OSError, ValueError): script = None
    if not script: print('__mason_routine_missing__'); sys.exit(0)
elif mode == 'issues':
    limit = int(args[0])
    item = read(root, 'issues.md', limit, limit, skip=True)
    print(json.dumps(item[0] if item is not None else None))
elif mode == 'flush-raw':
    key, raw = args
    if not re.fullmatch(r'[0-9]+-[0-9]+', key): raise ValueError('invalid range key')
    text = base64.b64decode(raw.encode('ascii'), validate=True).decode('utf-8')
    log = directory(root, 'log', True)
    raw_dir = directory(log, 'raw', True)
    name = key + '.md'
    if read(raw_dir, name, RAW_EXCERPT_MAX_BYTES, RAW_EXCERPT_MAX_BYTES) is None:
        write_atomic(raw_dir, name, text)
elif mode == 'flush-notes':
    key, date, raw_notes, has_issues, raw_issues = args
    if not re.fullmatch(r'[0-9]+-[0-9]+', key): raise ValueError('invalid range key')
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', date): raise ValueError('invalid date')
    notes = base64.b64decode(raw_notes.encode('ascii'), validate=True).decode('utf-8').strip()
    issues = None
    if has_issues == '1':
        issues = base64.b64decode(raw_issues.encode('ascii'), validate=True).decode('utf-8')
    log = directory(root, 'log', True)
    if issues is not None:
        write_atomic(root, 'issues.md', issues)
    marker = '<!-- compaction-flush:' + key + ' -->'
    found = False
    try:
        with os.scandir(log) as entries:
            for entry in itertools.islice(entries, FLUSH_MARKER_SCAN_FILES):
                name = entry.name
                if not re.fullmatch(r'\d{4}-\d{2}-\d{2}\.md', name): continue
                item = read(log, name, FLUSH_MARKER_FILE_MAX_BYTES, FLUSH_MARKER_FILE_MAX_BYTES, skip=True)
                if item is not None and marker in item[0]:
                    found = True
                    break
    except OSError:
        pass
    if not found:
        item = read(log, date + '.md', LOG_FILE_MAX_BYTES, LOG_FILE_MAX_BYTES)
        existing = item[0] if item is not None else ''
        body = notes or '(no new notes)'
        section = '## Memory flush — ' + date + ' ' + marker + '\n\n' + body + '\n'
        text = existing
        if text and not text.endswith('\n'): text += '\n'
        if text: text += '\n'
        write_atomic(log, date + '.md', text + section)
else:
    profile_limit, issues_limit, discovery_max, header_max, skill_max = map(int, args)
    profile = read(root, 'profile.md', profile_limit, skip=True)
    issues = read(root, 'issues.md', issues_limit, skip=True)
    try: skills = directory(root, 'skills')
    except OSError as e:
        if e.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR, errno.EACCES): raise
        skills = None
    found = []
    if skills is not None:
        with os.scandir(skills) as entries:
            for entry in itertools.islice(entries, discovery_max):
                name = entry.name
                if not re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*', name) or len(name) > SKILL_NAME_MAX_CHARS: continue
                try: child = directory(skills, name)
                except OSError as e:
                    if e.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR, errno.EACCES): continue
                    raise
                try: item = read(child, 'SKILL.md', header_max, skill_max, skip=True)
                finally: os.close(child)
                if item is None: continue
                raw = item[0].replace('\r\n', '\n').replace('\r', '\n')
                header = re.match(r'^---\n.*?\n---[ \t]*(?:\n|\Z)', raw, re.S)
                if header: found.append([name, header.group(0), item[1]])
    print(json.dumps(dict(profile=profile[0] if profile else None, issues=issues[0] if issues else None, skills=found)))
`;
