# Small server profile

Build the fork from the server repository root. The second build adds Hono
on Bun. Skip it and use the first image if you need custom ping throttling,
a non-root site URL or a custom nginx configuration.

```sh
docker build -f docker/Dockerfile -t seafile-mc:13.0.32-fork .
docker build -t seafile-mc:13.0.32-webapi webapi
```

CI publishes both tested images for amd64 as
ghcr.io/awaken-consultancy/seafile-mc:13.0.32-fork and :13.0.32-webapi.

For the bundled Compose stack, keep low-memory.cnf beside the base Compose
file. Set SEAFILE_IMAGE to the local tag in the existing environment. Check
the merged configuration before recreating services during a maintenance
window. Use the same project name, volumes and environment as the installation.

```sh
cd docker/compose
docker compose -f seafile-server.yml -f low-memory.yml config --quiet
docker compose -f seafile-server.yml -f low-memory.yml up -d
```

The profile changes no persisted Seafile settings. Roll back by removing
the override, restoring the previous image tag and running the original
Compose command. Never delete the data volumes. With a custom stack, merge
the three environment variables and MariaDB config mount into the matching
services, alongside any existing MariaDB config mount or startup command.
Add the mount, do not replace the existing one. Keep your existing cache
provider, startup command, packet size and connection timeout. Check for
an existing GUNICORN_CMD_ARGS first.

## Behind an existing reverse proxy

reverse-proxy.yml is an override for a server that already runs Nginx Proxy
Manager or similar. Set these in .env:

* PROXY_NETWORK: the existing Docker network of the proxy
* SEAFILE_BIND_ADDRESS: a LAN or VPN address for the direct port
* SEAFILE_DIRECT_PORT: 8091 by default
* CSRF_TRUSTED_ORIGINS: every other address people sign in from, separated by
  commas, for example http://192.0.2.10:8091. They are added to the ones in
  seahub_settings.py. Leave ALLOWED_HOSTS at its default: a custom list sends
  most browser requests back to Seahub.
* GUNICORN_CMD_ARGS: for example "--workers 2 --timeout 300"
* INNODB_BUFFER_POOL_SIZE: 256M by default. This wins over low-memory.cnf, so
  set 32M when using both files.

The override sends the logs of the server, file server and Seahub to
docker logs. A power cut can lose the last second of database changes
(innodb-flush-log-at-trx-commit=2). Keep Redis: with memcached, sign-in
stays on Seahub.

With the webapi image, GET /healthz answers 200 when the database, cache and
file server respond and 503 otherwise, naming the part that failed. It does
not check or wake Seahub.

## Backup and restore

backup.sh saves a running server from the Docker host. On Linux run it as root,
because the server's files belong to root:

```sh
sudo ./backup.sh /opt/seafile-data /path/to/backup
```

It dumps the three databases first, then copies the files. Do not run garbage
collection at the same time. Nothing is ever deleted from the backup folder,
so it grows until you prune it. Logs and other databases are not included.
It contains passwords and keys, so keep it private.

To restore, stop the seafile container, load the dump into the running
database container, copy data/ back to seafile/ in the data folder and start
the seafile container again:

```sh
gunzip -c BACKUP/databases/DATE.sql.gz | docker exec -i seafile-mysql \
  sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mariadb -uroot'
rsync -a BACKUP/data/ /opt/seafile-data/seafile/
```

Deleted libraries stay in the trash for 30 days (expire_days in the
library_trash section of seafile.conf). Garbage collection with --rm-deleted
frees their space only after that, or after an admin deletes them from the
trash, and reports how many it skipped.

## On-demand Seahub

With the webapi build and the stock loopback Gunicorn configuration you can
also append `-f on-demand.yml` to both Compose commands above. Use the Go
file server. Omit the override to return to always-on Gunicorn. Do not
override the Gunicorn bind address or daemon mode. Set SEAFILE_IMAGE to
the webapi image tag (for example seafile-mc:13.0.32-webapi): with the
fork-only image the supervisor is not installed and idle mode stays inert,
while the health check keeps failing on the missing supervisor.

Seahub boots once to export settings. A small Go process listens on
127.0.0.1:8000, forwards connections without replay and stops Gunicorn
after 120 seconds without open connections. SEAHUB_IDLE_SECONDS accepts
1 through 86400, or 0 to disable. An unsupported request wakes it again.
The health check probes the supervisor, public ping and file server.
It does not test login. A separate login or root probe will wake Seahub.
If Hono is down, the ping probe can still succeed through the Seahub
fallback and wake Gunicorn on every check, so a green health check does
not prove the webapi path is serving. An invalid SEAHUB_IDLE_SECONDS
value falls back to running Gunicorn directly.

This is still a staged migration. 2FA, single sign-on, password reset by mail,
admin logs, office viewers, editors, department management and
languages other than English still need Django. Keep Seahub installed,
including its startup and migration scripts.

## Tradeoffs

* One preloaded Gunicorn worker keeps the stock four threads. Slow requests
  can queue, and worker restarts can temporarily affect all requests. Raise
  the worker count for busier deployments.
* The 64 MiB Go filesystem cache setting caps the existing fs_cache_limit
  estimate. Seafile uses a quarter of this value as the object cost budget.
  Smaller caches may cause more reads during large syncs.
* The 32 MiB InnoDB buffer pool trades database cache capacity for memory.
  Check read latency and buffer pool misses with real history and library
  sizes. Remove the database override independently if necessary.
* This is a working set target. There is no hard memory limit. Migrations,
  cache growth, concurrent uploads and garbage collection can exceed it.

## TypeScript migration

The optional image runs Hono on Bun under a dedicated webapi account.
nginx sends anonymous JSON GETs for /api2/ping/ and /api2/server-info/
to loopback. Server discovery reads the public settings exported at WSGI
startup and checks web-admin overrides in one database read.

For English UTC CE with local accounts and stock throttling, Hono also
handles supported JSON GETs with a token and no cookies. These include
authenticated ping, account info, the library list, file and directory
metadata, directory listings (including recursive traversal on both API
versions) and indexed new_history. The Go file server validates active
accounts and permissions via a restricted Unix socket. Directory walks
use server-provided child IDs. Author profiles are fetched in one batch.
For nonrecursive v2.1 listings with with_thumbnail=true, Hono checks the
requested cache size in batches and includes preview URLs only for cached
files in unencrypted libraries. Logged-in browsers and api2 image requests
can fetch cached JPEGs without waking Seahub. Go checks the active account,
file permission and library encryption, then resolves the current file ID
before opening the cache. Browser responses support If-Modified-Since.
A missing image thumbnail is created by a short Python process that runs
Seahub's own scaling code without Django (webapi/thumbnail.py,
fileserver/webapi_thumbnail.go). Go starts it as nobody with time and memory
limits, one image at a time, so a folder of large photos fills in slowly.
PSD, HEIC, SVG and PDF thumbnails, images over Seahub's size limits,
nonstandard cache settings, sizes above 4096 and previews larger than 1 MiB
still go to Seahub.
Requests exceeding 50,000 visited entries, 128 levels or 1,000 authors
fall back to Seahub, as do changed device metadata, unsupported options
and service failures.

The library list covers owned, shared, group and public libraries with any
type filter. Go reads each section as the caller, so a revoked share or a
removed group member disappears from the next response. One library with a
permission other than r or rw, an invalid department owner or a corrupted state
sends the whole request to Seahub, so clients never get a partial list.
Public libraries also go to Seahub for users with a non-default role.

Native handling needs TIME_ZONE UTC or Etc/UTC (the default) and the stock
middleware list. ENABLE_LIMIT_IPADDRESS turns it off, except for anonymous
ping and server discovery. The exported settings are deleted when the
container starts, so Hono waits for Seahub to write current ones.

For session-based new_history requests, Seahub checks permissions, file
existence and retention before calling Hono over a private Unix socket.
Hono follows the file UUID through renames within the library and fetches
the total, page, profile fields and primary avatar flags in one statement.
Startup adds an index on avatar_avatar(emailuser, primary) if needed.
Seahub still resolves custom avatars and non-UTC timestamps. Requests
over 200 rows, unsupported pagination and service failures use the old
handler. The commit-based history endpoint stays on Seahub.

The Hono process inherits the existing application database credentials
and uses a pool of up to four connections. It receives neither the root
password nor the JWT key. Use the standard single-instance CE database
configuration with matching container environment and persisted settings.
Hono rechecks device tokens on each request and updates only last_accessed
for an active device at ten-minute intervals. The account has the same database
privileges as Seafile. The ping throttle is a separate 3,000 requests per
minute window per nginx remote address. It resets on restart and does not
inherit custom throttles or whitelists. Clients behind a proxy can share a
bucket. Authenticated native requests use a separate per-user 3,000/minute
window. Its counts are independent of Seahub, so clients using both can
exceed a single shared limit.

Under the same conditions Hono (webapi/writes.ts, fileserver/webapi_writes.go)
mints file server tokens for api2 upload, update and block links and for
download links (with the audit event). It also answers download-info (sync
token included) and repo info. It handles api2 and v2.1 mkdir, rename and
delete for folders, api2 file create, rename, delete, move and copy, and api2
library rename. api2 reloaddir and create_parents are supported.
These calls make no Seahub database writes. Go repeats Seahub's checks:
folder permission with read-only repo status, quota, owner and name
validity. It finishes them before the first mutation. Any denial goes to
Seahub, which writes the exact error. Seahub also handles: folder moves,
copy with reloaddir, cross-library moves and copies over 100 MiB or with an
encrypted library, virtual libraries, reloaddir in a tagged subfolder, SeaDoc
and Excalidraw deletes, devices after a client upgrade and non-English
download-info. A failed mutation returns 500.

For the mixed read/write routes, password login and public links, nginx
hands off to Seahub only on an explicit 418. A gateway error can arrive
after a committed change. nginx returns that error to the caller without
replaying the request, even when Bun is down. Check the resulting state
before retrying. Discovery and dedicated read routes retain gateway fallback.

Token clients can also create plain and client-encrypted libraries, delete
their own libraries and look up their default library (webapi/repos.ts,
fileserver/webapi_repos.go). Go repeats the role, name, key and ownership
checks. Hono then writes the same activity and cleanup rows as Seahub in one
transaction. If those rows cannot be written the answer is 500, as in Seahub,
and the request is not repeated. If a delete outlasts 30 seconds its share
rows can remain. Library templates, automatic
metadata, a custom repo_created_callback, and wiki or subfolder deletions stay
on Seahub. Saving the encrypted library option in the web settings keeps
encrypted creation on Seahub until that database row is removed.

An idle desktop client with an English system language does not wake Seahub
(webapi/client.ts, fileserver/webapi_client.go). Hono answers its unread
count, starred items, avatars, groups, account and server info, and mints the
sync tokens of /api2/repo-tokens/ after Go has checked each library. Avatars
are native once Seahub has rendered the requested size. Clients in another
language still wake Seahub every five minutes, because the library list
contains translated times.

The web app's file operations work with its cookie session under the same
conditions as cookie reads: upload and update links, folder and file create,
rename and delete, batch delete, move and copy within one library, starring
and library deletion. Hono repeats the CSRF check Django REST Framework
applies, including Origin, Referer over HTTPS and CSRF_TRUSTED_ORIGINS. It
never rejects a request itself: anything that fails or is unclear goes to
Seahub. New Office, SeaDoc and
Excalidraw files, and installations with custom ALLOWED_HOSTS or
forwarded-host settings stay on Seahub.

Owners manage their share and upload links natively, with a token or a web
session (webapi/links.ts, fileserver/webapi_links.go): list, create, change,
delete and clean up, plus the older api2 link calls. Go confirms the account,
its role and its library permission before Hono changes a row. Another
user's link always goes to Seahub. Link passwords use Seahub's own reversible
format and the key in the private web.json. After an admin web setting
changes, Seahub handles links until it restarts. Links for email addresses,
libraries administered by someone other than the owner, published libraries
and all error messages stay on Seahub.

Sharing libraries and folders with users and groups is native too
(webapi/shares.ts, fileserver/webapi_shares.go): adding, changing and
removing shares, leaving a share, and the lists of what you share. Every
target is checked before anything changes. Notifications and permission
audit events match Seahub. Sync clients lose a share withdrawn this way at
once. The image also patches Seahub so that library admin rights end with the
share. Unshared admins used to keep some of them. Department libraries are
native for their department admins (tests/docker/check_departments.py).
Custom permissions and public libraries stay on Seahub.

Anonymous visitors of plain links are served by webapi/public.ts and
fileserver/webapi_public.go. A plain link has no password or user scope and
has not expired, and the visitor uses English and has no session cookie.
This covers folder pages, downloads, upload pages, and file pages for images,
SVG, PDF, video, audio and types without a preview. The link, the web
settings and the owner's account and permission are read again on every
request. A visit is counted once: if the counter may have changed, a failure
is a 500 and Seahub does not repeat it. Image thumbnails and zip downloads of
plain links are native too. Libraries with file tags still wake Seahub. SHARE_LINK_LOGIN_REQUIRED, custom throttles and two-factor login keep
all public links on Seahub.

Password-protected share and upload links work without Django
(webapi/public.ts, webapi/public_writes.ts), including the password page. A
link stays unlocked for that visitor only, and locks again when its password
changes. Logged-in visitors, links for specific users, text and Markdown
previews, upload notices and saving shared files to a library are native too.
Email verification codes, old password hashes, configured Office viewers and refusals
stay on Seahub.

Internal links, library API tokens, file comments and share information are
native for signed-in users (webapi/user_calls.ts). With the notification
server on, comment changes stay on Seahub. The image also patches Seahub so
that file comments can only be reached through the library that holds the file.
Before this, a member of any library could read and change them by file id.
It also makes previews of a share link check the link's password and whom the
link is for, like its pages do.

Browser sign-in and sign-out are native (webapi/login.ts, webapi/session.ts,
webapi/accounts.ts, webapi/signin.ts, fileserver/webapi_signin.go). Seahub
renders the stock pages once at startup. Hono writes a normal Django session,
the last login and the login log in one transaction. Wrong passwords count in
the same Redis counters as in Seahub. Changing a password, forced or not, the
profile page, the language switch, mail intervals and the WebDAV password are
native too. Changing a password also ends every sync token of the account,
including ones no client has used yet. Seahub handles the attempt that reaches
the limit, CAPTCHA, account freezing, password reset by mail, two-factor
login, non-default roles and single sign-on.

The activity feed, notifications, groups, user search, linked devices and the
user's own profile are native as well (webapi/activities.ts, notifications.ts,
groups.ts, accounts.ts, fileserver/webapi_groups.go). Group changes write the
same notifications and audit rows as Seahub. If those rows cannot be saved the
answer is 500 and Seahub does not repeat the change. Department members
and libraries are native. Creating, renaming and deleting departments,
organizations, LDAP or custom user search and contact email changes stay on
Seahub.

The system admin pages and most admin API calls run in Hono and Go
(webapi/admin.ts, webapi/admin_users.ts, fileserver/webapi_admin.go). Every
request checks that the account is active staff at that moment and that its
admin role allows the call. CSRF checks, sudo mode for pages and the admin log
work as in Seahub. Actions that may send mail stay on Seahub when a mail server
is configured. The sudo password page, saving web settings and statistics are
native (webapi/admin_stats.ts). Logs, organizations, and Excel import and
export stay on Seahub.
Turning on two-factor authentication or terms and conditions returns the whole
panel to Seahub. Pages that need to render a system notice still use Seahub.

Opening and downloading files while logged in no longer wakes Seahub
(webapi/files.ts, webapi/zip.ts, fileserver/webapi_files.go). This covers
images, SVG, PDF, video, audio, text and Markdown pages, raw and history
downloads, and zip downloads. The file server checks access again on every
request. When no Office editor is configured, document and spreadsheet pages
show the usual unsupported preview message and permitted download links,
including on public shares. Configured Office viewers, text files over 4 MiB
or outside UTF-8, and encrypted libraries still open through Seahub.

File details include the last modifier's cached avatar. Both Hono and the
patched Seahub report the requesting user's star on a file. Previously, the
file appeared starred to everyone if anyone in the library starred it.

Around a library, its details, tags, related users, trash and history are
native (webapi/library.ts, webapi/trash.ts, fileserver/webapi_library.go).
So are creating and unlocking password-protected libraries, moves and copies
between unencrypted libraries with progress and cancel, and restoring files,
folders, libraries and deleted libraries. Transfers and permanent trash cleanup of
department libraries, transfers of encrypted libraries, and SeaDoc files stay on Seahub. If an administrator
changes a web setting, history limits, trash cleanup and creating encrypted
libraries return to Seahub until it restarts.

The file server refuses the direct address of a view-only file link, except
for PDF, video and Markdown files, whose viewers load the file from there. A
visitor who can view such a file can still save it.

Startup makes three path columns compare byte for byte (VirtualRepo,
share_fileshare and share_uploadlinkshare). Before this, sharing /docs in a
library that already shared /Docs gave access to /Docs. Existing shares are
not changed, so check libraries with folder names that differ only in case or
accents. The change locks each table once while it is rewritten.

Hono (webapi/auth.ts, fileserver/webapi_auth.go) also answers password
login at /api2/auth-token/ when Seahub uses Redis and the anon throttle is
60/minute. Passwords are checked with the same ccnet RPCs Seahub uses
(get_emailuser_with_import, validate_emailuser). Login id and contact email
mapping, the disabled-account error, v1 tokens and v2 device tokens (reuse,
update, wipe) match Seahub. Failed attempts increment Seahub's own Redis
counter (:1:UserLoginAttempt_...). LOGIN_ATTEMPT_LIMIT,
FREEZE_USER_ON_LOGIN_FAILED and ENABLE_TWO_FACTOR_AUTH come from the settings
file or the admin web settings rows. Seahub still handles: the attempt
that would freeze an account (it emails admins), users with a 2FA device
while 2FA is on, any OTP, S2FA or trust-device header, cookies, multipart
bodies, partial or invalid device fields, unknown platforms, non-default
roles, a login string that matches one account while mapping to another,
and DRF field errors. The anon throttle window lives in Hono's memory per
X-Forwarded-For chain, like the read throttle above. It is not shared with
Seahub.

## Reproduce

Keep the old fork image tagged separately as seafile-mc:before. The harness
uses the sibling seafile repository, disposable MariaDB 10.11 and Redis 7
containers, anonymous volumes and a loopback port. Run from the server root.

```sh
python3 tests/docker/check_replay.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_native.py seafile-mc:13.0.32-webapi --idle
python3 tests/docker/check_writes.py seafile-mc:13.0.32-webapi --benchmark
python3 tests/docker/check_web_writes.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_repos.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_client.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_links.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_shares.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_public_links.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_protected_links.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_user_calls.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_libraries.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_web.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_history.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_accounts.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_signin.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_admin.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_admin_logs.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_departments.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_operations.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_file_views.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_library_views.py seafile-mc:13.0.32-webapi
python3 tests/docker/check_auth.py seafile-mc:13.0.32-webapi --idle
python3 tests/docker/bench_memory.py seafile-mc:before
python3 tests/docker/bench_memory.py seafile-mc:13.0.32-webapi --low-memory --webapi
```

The native test compares token responses against cookie-forced Seahub,
then repeats the reads with Gunicorn stopped. It uses five seconds of idle
time and exercises concurrent cold requests, password login, a second
user, remote wipe, disabled accounts and token revocation.

In the memory harness each endpoint gets 40 requests at each concurrency. The history fixture
uses 20 revisions by one author and duplicates event rows in the test DB
because rapid writes are coalesced. The test checks single-byte, partial
and multi-block HTTP ranges and stops Hono to check nginx fallback.
Sum the three Docker memory readings at each sample. Process PSS values
are in KiB and may omit processes running under another UID.

## Sustained load

Run the disposable stack on a Docker host with cgroup v2. The default
two-minute test adds 100,000 synthetic history rows for one file and
lists a 1,000-file library while two workers upload random 1 MiB files
and verify every download byte for byte. Each worker has its own library.
Pass both client paths to add two independent desktop daemon uploads.
The daemon copies use temporary homes, worktrees and sockets.

```sh
python3 tests/docker/bench_load.py seafile-mc:13.0.32-webapi
python3 tests/docker/bench_load.py seafile-mc:13.0.32-webapi --seconds 300 \
  --daemon ../build/engine/daemon/seaf-daemon --searpc ../build/libsearpc
```

The report includes operation counts and p95 time per worker. Transfer
times include download verification and, for desktop uploads, polling
for sync completion. The maximum sampled sum of memory.current includes
file cache and can miss brief spikes. Compare runs with the same duration
and host settings. Docker stats excludes some cache from the earlier
working set measurements. CI runs the API workload for 60 seconds.

On Docker Desktop arm64 on 2026-12-21, a 120-second run with both
desktop clients verified 389 API transfers and 71 sync transfers.
The highest sampled stack charge was 668.6 MiB including cache.
The 1,000-file listing took 144 ms at p95. History took 1.27 s at p95
with all 100,000 added revisions on one file. Other disposable test
stacks were active on the same host, so these timings include contention.

## On-demand measurements, 2026-12-21

On Docker Desktop arm64 with disposable MariaDB and Redis, the three
containers totaled 251–257 MiB with Gunicorn stopped after a small fixture.
Four simultaneous cold login pages completed in 0.77–0.89 seconds.
These are idle snapshots with a small database. Active web sessions,
large listings and concurrent transfers can use substantially more.

One 20,000-file recursive listing took 18.45 seconds through Seahub and
0.23 seconds through Hono and Go. Parsed JSON matched. The client sync
run took 13.4 seconds including verification, so the listing improvement
affects the benchmark timer as well as the API. This does not measure
upload throughput in isolation. In a separate 20-author history run,
the native median was 2.46 ms versus 9.87 ms through Seahub.

## Indexed history comparison, 2026-12-21

The disposable history test compares the same database and worker with
Hono running and stopped. With 20 synthetic authors and 40 warm requests
per handler, the median fell from 10.41 to 5.45 ms and p95 from 11.88
to 6.74 ms. MariaDB logged three reads of the history, profile or avatar
tables for the warm Seahub request and one for Hono. These counts exclude
authentication, permissions and unrelated tables. The fixture includes a
custom nickname and contact email and uses default avatars. This test
compares whole handlers, so it cannot isolate batching from the runtime
and ORM changes.

The final low-memory image measured 466.5 MiB after the API workload and
462.8 MiB after range transfers across Seafile, MariaDB and Redis. A prior
build measured 566.9 MiB after the API workload. The difference was not
isolated. These snapshots do not guarantee a sub-500 MiB peak.

## Earlier local measurements before the history port, 2026-12-21

Docker Desktop on arm64, loopback HTTP, fresh CE 13.0.32 fork, Go file
server, one test user. The test image layered the rebuilt Linux Go binary
and Seahub patch onto the local fork, then built the optional web API.
The paired runs below compare the whole change set, including the profile.
These are warm snapshots and medians, not peak usage or production estimates.

| Metric | Existing fork | Low memory + Hono |
|---|---:|---:|
| Seafile after API workload | 797.1 MiB | 362.8 MiB |
| MariaDB | 140.8 MiB | 81.2 MiB |
| Redis | 9.9 MiB | 9.7 MiB |
| Total | 947.8 MiB | 453.7 MiB |
| Total after range workload | 995.3 MiB | 452.6 MiB |
| Anonymous ping | 2.59 ms | 0.67 ms |
| File history, 20 commits | 10.47 ms | 6.07 ms |
| Indexed history, 20 synthetic rows | 9.93 ms | 5.69 ms |
| Library list | 5.11 ms | 4.93 ms |
| File detail | 7.40 ms | 7.22 ms |
| Login page | 10.06 ms | 8.55 ms |
| Login page, four concurrent requests | 16.07 ms | 28.31 ms |
| File detail, four concurrent requests | 13.09 ms | 19.45 ms |

A separate tuned run used 453.2 MiB after the API workload. Earlier trials
on the same machine had much higher and more variable latency. Recheck
against a representative database and real concurrency before deployment.
