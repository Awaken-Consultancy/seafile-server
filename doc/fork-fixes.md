# Fork fixes

Branch `dev/server-fixes`, based on upstream `v13.0.32-server`. Upstream issue
numbers refer to haiwen/seafile (issues are disabled on seafile-server).

| Issue | Problem | Fix |
|---|---|---|
| #3130 | Uploading a file with `replace=1` (or update-api) onto a folder's name replaced the folder and its whole subtree | Go `addNewEntries` and C `add_new_entries` never replace a folder with a file; the upload gets a unique name instead (folder over folder still replaces). `checkFileExists` only matches regular files |
| #3131 | `updateBranch` DB errors were treated as "head moved" and retried, hiding the real error | Sentinel `errHeadCommitChanged`; only that is retried, other errors are returned |
| #3092 | GC deleted entries while reading the directory and ignored unlink errors, so it reported success and left blocks behind forever | `seaf_remove_store_dir` lists each directory first and returns -1 if anything is left, so GC keeps the `GarbageRepos` row and retries |
| #3140 | A fully received upload was discarded if the client disconnected while the server indexed it | Indexing uses `context.WithoutCancel(r.Context())` |
| #3127 | File names of 250+ bytes failed with 500 | Upload temp files (Go and C fileserver) no longer embed the file name, whose random suffix pushed it past NAME_MAX |
| #3128 | Copies inside one library ignored the quota | Same-library copy paths call `check_quota_for_copy` before committing |

Not changed: #3119 (quota refusal uses HTTP 443). Desktop clients depend on
443 (`HTTP_NO_QUOTA`), so changing it would break them.

## Docker image

`docker/Dockerfile` builds the official `seafileltd/seafile-mc:13.0.32` image with
this fork's `seaf-server` (C fileserver included), `seafserv-gc` and Go `fileserver`
swapped in, plus two startup fixes:

- The container exits when startup fails (DB not ready, seaf-server crash). Upstream
  idles forever with nothing running, so `restart: unless-stopped` never recovers it.
- `ensure_indexes.py` adds the missing `FileHistory(repo_id_path_md5, timestamp)`
  index on start. seafevents' SQL omits it, and without it each file history lookup
  walks the whole timestamp index, pinning MariaDB once the table grows. It skips
  tables that already have an index starting with `repo_id_path_md5`.

```sh
docker build -f docker/Dockerfile -t seafile-mc:13.0.32-fork .
```

## Checks

- `cd fileserver && go test -run TestAddNewEntries .`
- `python3 tests/docker/check_fixes.py --image seafile-mc:13.0.32-fork [--go-fileserver]`
  starts a throwaway server and checks each fix. Run it with `--image
  seafileltd/seafile-mc:13.0.32` to see which bugs the stock image has. Needs the
  sibling `seafile` repo (for `tests/disposable/run.py`).

## Compose

`docker/compose/seafile-server.yml` is the official 13 CE compose file with this
image as the default, a redis health check, and a 300 s start grace period. Keep
your existing `.env`, but set `SEAFILE_IMAGE=ghcr.io/hanzhi227/seafile-mc:13.0.32-fork`
there, because the official `.env` overrides the compose default.
