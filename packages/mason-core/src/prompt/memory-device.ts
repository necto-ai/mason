// One round trip over Pi. Pin each directory and reject symlinks, special files, and hard links.
// This constrains Mason's own I/O, not the agent's general-purpose workspace tools.
export const MEMORY_DEVICE_SCRIPT = String.raw`
import errno, itertools, json, os, re, secrets, stat, sys
mode, path, *args = sys.argv[1:]
ROUTINE_SCRIPT_MAX_BYTES = 32768
EVENT_LOG_MAX_BYTES = 16 * 1024 * 1024
SKILL_NAME_MAX_CHARS = 64

def directory(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
            os.fsync(parent)
        except FileExistsError: pass
    return os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)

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
    if mode == 'prompt': print('null'); sys.exit(0)
    raise
if mode == 'probe': sys.exit(0)
if mode in ('routine', 'check-routine'):
    name = args[0]
    script = read(directory(root, 'routines'), name + '.sh', ROUTINE_SCRIPT_MAX_BYTES, ROUTINE_SCRIPT_MAX_BYTES)
    if not script:
        if mode == 'routine': print('__mason_routine_missing__'); sys.exit(0)
        raise ValueError('missing routine')
    if mode == 'check-routine': sys.exit(0)
    os.execlp('bash', 'bash', '-c', script[0], name, args[1])
if mode == 'rules':
    limit = int(args[0])
    item = read(root, 'event-filter.txt', limit + 1, limit)
    if item is None or len(item[0].encode('utf-8')) > limit: raise ValueError('missing or oversized rules')
    print(json.dumps(item[0]))
elif mode == 'project':
    name, raw = args
    event = json.loads(raw)
    log = directory(root, 'log', True)
    item = read(log, name, EVENT_LOG_MAX_BYTES, EVENT_LOG_MAX_BYTES)
    events = json.loads(item[0]) if item is not None else []
    if not any((old['source'], old['id']) == (event['source'], event['id']) for old in events):
        temp = '.mason-event-' + secrets.token_hex(16)
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=log), 'w', encoding='utf-8') as file:
            try:
                json.dump(events + [event], file, indent=2)
                file.write('\n')
                file.flush()
                os.fsync(file.fileno())
                os.replace(temp, name, src_dir_fd=log, dst_dir_fd=log)
                os.fsync(log)
            finally:
                try: os.unlink(temp, dir_fd=log)
                except FileNotFoundError: pass
else:
    profile_limit, discovery_max, header_max, skill_max = map(int, args)
    profile = read(root, 'profile.md', profile_limit, skip=True)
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
    print(json.dumps(dict(profile=profile[0] if profile else None, skills=found)))
`;
