# Fork fixes

Branch `dev/server-fixes`, based on upstream `v13.0.32-server`. Upstream issue
numbers refer to haiwen/seafile (issues are disabled on seafile-server).

| Issue | Problem | Fix |
|---|---|---|
| #3130 | Uploading a file with `replace=1` (or update-api) onto a folder's name replaced the folder and its whole subtree | Go `addNewEntries` and C `add_new_entries` never replace a folder with a file; the upload gets a unique name instead (folder over folder still replaces). `checkFileExists` only matches regular files |
| #3131 | `updateBranch` DB errors were treated as "head moved" and retried, hiding the real error | Sentinel `errHeadCommitChanged`; only that is retried, other errors are returned |
| #3092 | GC deleted entries while reading the directory and ignored unlink errors, so it reported success and left blocks behind forever | `seaf_remove_store_dir` lists each directory first and returns -1 if anything is left, so GC keeps the `GarbageRepos` row and retries |
| #3140 | A fully received upload was discarded if the client disconnected while the server indexed it | Indexing uses `context.WithoutCancel(r.Context())` |
| #3127 | File names of 250+ bytes failed with 500 | The resumable upload temp file no longer embeds the file name, whose random suffix pushed it past NAME_MAX |
| #3128 | Copies inside one library ignored the quota | Same-library copy paths call `check_quota_for_copy` before committing |

Not changed: #3119 (quota refusal uses HTTP 443). Desktop clients depend on
443 (`HTTP_NO_QUOTA`), so changing it would break them.

Checks: `cd fileserver && go build ./... && go test -run TestAddNewEntries .`.
The C changes compile (`seafserv-gc` links); the C fileserver needs libevhtp.
