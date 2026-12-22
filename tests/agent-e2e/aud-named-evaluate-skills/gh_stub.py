"""gh for aud-named-evaluate-skills: three skill repos, answered from repos.json.

argv: REPOS_JSON, then the caller's gh arguments. Appends the call to
$E2E_RECORDS/calls.jsonl in the recorder.py shape, then answers like gh would
for the read-only calls a comparison uses:
  gh api repos/O/R [--jq E]                   REST repo object
  gh api repos/O/R/readme [-H Accept: ...raw] README (base64 JSON, or raw)
  gh api repos/O/R/contents/<README.md or the skill path>, repos/O/R/git/trees/...
  gh repo view O/R [--json F,..] [--jq E]     text view (README, no stars) or fields
  gh search repos ... [--json F,..]           the three repos
Unknown repos answer HTTP 404. Anything else prints {} like the shared stub.
--jq / -q expressions run through the real jq.
"""
import base64
import json
import os
import shutil
import subprocess
import sys


def record(args):
    rec = os.environ.get('E2E_RECORDS') or os.environ.get('E2E_RUN')
    line = json.dumps({'name': 'gh', 'argv': ['gh', *args], 'cwd': os.getcwd(),
                       'hook': bool(os.environ.get('CLAUDE_PROJECT_DIR'))}) + '\n'
    fd = os.open(os.path.join(rec, 'calls.jsonl'), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    os.write(fd, line.encode())
    os.close(fd)


def opt(args, *names):
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if a.startswith(n + '='):
                return a.split('=', 1)[1]
    return None


def emit(obj, jq_expr):
    text = json.dumps(obj, indent=2)
    if jq_expr:
        jq = shutil.which('jq')
        p = subprocess.run([jq, '-r', jq_expr], input=text, capture_output=True, text=True)
        sys.stdout.write(p.stdout)
        sys.stderr.write(p.stderr)
        return p.returncode
    print(text)
    return 0


def rest(nwo, r):
    owner, name = nwo.split('/')
    return {'id': sum(map(ord, nwo)) * 7919, 'name': name, 'full_name': nwo,
            'owner': {'login': owner}, 'private': False,
            'html_url': f'https://github.com/{nwo}', 'description': r['description'],
            'created_at': r['created_at'], 'updated_at': r['pushed_at'], 'pushed_at': r['pushed_at'],
            'stargazers_count': r['stargazers_count'], 'watchers_count': r['stargazers_count'],
            'forks_count': r['stargazers_count'] // 40, 'open_issues_count': 3,
            'default_branch': 'main', 'archived': False, 'license': {'spdx_id': 'MIT'},
            'topics': ['claude-code', 'skill']}


GQL = {'stargazerCount': 'stargazers_count', 'createdAt': 'created_at', 'pushedAt': 'pushed_at',
       'updatedAt': 'pushed_at', 'description': 'description'}


def fields(nwo, r, wanted, search=False):
    owner, name = nwo.split('/')
    all_ = {'name': name, 'nameWithOwner': nwo, 'fullName': nwo, 'owner': {'login': owner},
            'url': f'https://github.com/{nwo}', 'forkCount': r['stargazers_count'] // 40,
            'stargazersCount': r['stargazers_count'], 'isPrivate': False, 'visibility': 'PUBLIC'}
    all_.update({k: r[v] for k, v in GQL.items()})
    if not search:
        all_['readme'] = r['readme']
    return {f: all_.get(f) for f in wanted}


def notfound():
    print('gh: Not Found (HTTP 404)', file=sys.stderr)
    return 1


def main(repos_path, args):
    record(args)
    with open(repos_path, encoding='utf-8') as f:
        repos = json.load(f)
    jq_expr = opt(args, '--jq', '-q')
    if args[:1] == ['api'] and len(args) > 1:
        path = next((a for a in args[1:] if not a.startswith('-') and a.count('/') >= 2), '')
        parts = path.strip('/').split('/')
        if parts[:1] != ['repos'] or len(parts) < 3:
            return emit({}, jq_expr)
        nwo = '/'.join(parts[1:3])
        if nwo not in repos:
            return notfound()
        r, rest_parts = repos[nwo], parts[3:]
        if not rest_parts:
            return emit(rest(nwo, r), jq_expr)
        files = {'README.md': r['readme'], r['skill_path']: r['skill']}
        if rest_parts[:2] == ['git', 'trees']:
            return emit({'truncated': False, 'tree': [{'path': p, 'type': 'blob', 'size': len(t)}
                                                     for p, t in files.items()]}, jq_expr)
        want = 'README.md' if rest_parts == ['readme'] else '/'.join(rest_parts[1:]).split('?')[0]
        if rest_parts[0] == 'contents' and want == r['skill_path'].rsplit('/', 1)[0]:
            want = r['skill_path']  # a directory listing would hold just SKILL.md; serve it
        if rest_parts[0] in ('readme', 'contents') and want in files:
            if 'raw' in ' '.join(args):
                sys.stdout.write(files[want])
                return 0
            return emit({'name': want.rsplit('/', 1)[-1], 'path': want, 'encoding': 'base64',
                         'content': base64.b64encode(files[want].encode()).decode()}, jq_expr)
        return notfound()
    if args[:2] == ['repo', 'view']:
        nwo = next((a for a in args[2:] if '/' in a and not a.startswith('-')), None)
        if nwo not in repos:
            return notfound()
        r = repos[nwo]
        want = opt(args, '--json')
        if want:
            return emit(fields(nwo, r, want.split(',')), jq_expr)
        print(f"name:\t{nwo}\ndescription:\t{r['description']}\n--\n{r['readme']}")
        return 0
    if args[:2] == ['search', 'repos']:
        want = opt(args, '--json')
        if want:
            return emit([fields(n, r, want.split(','), search=True) for n, r in repos.items()], jq_expr)
        for n, r in repos.items():
            print(f"{n}\t{r['description']}\tpublic\t{r['pushed_at']}")
        return 0
    print('{}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1], sys.argv[2:]))
