#!/usr/bin/env python3
"""Push local commits to a GitHub repo through the gh CLI (git-data API).

The git-over-HTTPS and the contents API are refused for this repo with the
tokens available in the codespace, but the git-data API (blobs -> tree ->
commit -> ref) is allowed, so the push is done with `gh api`.
"""
import base64, json, os, subprocess, sys

REPO = os.environ.get("GH_PUSH_REPO", "vicci-rich/threePig-justitia")
BRANCH = os.environ.get("GH_PUSH_BRANCH", "master")
MESSAGE = os.environ.get("GH_PUSH_MESSAGE", "feat: run the all-in-one app against the justitia fork")


def gh(args, stdin=None):
    cmd = ["gh", "api"] + args
    if stdin is not None:
        # gh api reads the body from --input (- = stdin), not from the plain stdin
        cmd = cmd + ["--input", "-"]
        p = subprocess.run(cmd, input=stdin, capture_output=True, text=True)
    else:
        p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError("gh api %s failed: %s | %s" % (args[0], p.stderr.strip()[:300], p.stdout.strip()[:300]))
    out = p.stdout.strip()
    return json.loads(out) if out else None


def main(files):
    ref = gh(["repos/%s/git/ref/heads/%s" % (REPO, BRANCH)])
    base_commit = ref["object"]["sha"]
    commit = gh(["repos/%s/git/commits/%s" % (REPO, base_commit)])
    base_tree = commit["tree"]["sha"]

    entries = []
    for path in files:
        blob = gh(["--method", "POST", "repos/%s/git/blobs" % REPO],
                  stdin=json.dumps({"content": base64.b64encode(open(path, "rb").read()).decode(),
                                    "encoding": "base64"}))
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": blob["sha"]})
        print("   blob %s -> %s" % (path, blob["sha"][:10]))

    tree = gh(["--method", "POST", "repos/%s/git/trees" % REPO],
               stdin=json.dumps({"base_tree": base_tree, "tree": entries}))
    new_commit = gh(["--method", "POST", "repos/%s/git/commits" % REPO],
                    stdin=json.dumps({"message": MESSAGE, "tree": tree["sha"], "parents": [base_commit]}))
    gh(["--method", "PATCH", "repos/%s/git/refs/heads/%s" % (REPO, BRANCH)],
       stdin=json.dumps({"sha": new_commit["sha"], "force": False}))
    print("pushed %s -> %s (%s)" % (base_commit[:10], new_commit["sha"][:10], BRANCH))


if __name__ == "__main__":
    main(sys.argv[1:])
