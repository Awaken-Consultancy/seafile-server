#!/usr/bin/env bash
set -euo pipefail
umask 077

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 DATA_DIR BACKUP_DIR" >&2
  exit 2
fi

data_dir="$1"
backup_dir="$2"

if [ ! -d "$data_dir/seafile/seafile-data" ]; then
  echo "Error: $data_dir/seafile/seafile-data not found" >&2
  exit 1
fi

db="${SEAFILE_DB_CONTAINER:-seafile-mysql}"
app="${SEAFILE_CONTAINER:-seafile}"

# Garbage collection deletes blocks the dump may still refer to.
if docker exec "$app" pgrep -x seafserv-gc >/dev/null; then
  echo "Error: garbage collection is running" >&2
  exit 1
fi

mkdir -p "$backup_dir/databases" "$backup_dir/data"

# Database first: files are only ever added, so everything the dump refers to is in the later copy.
timestamp="$(date '+%Y-%m-%d_%H%M%S')"
final="$backup_dir/databases/$timestamp.sql.gz"
partial="$backup_dir/databases/$timestamp.sql.gz.partial"

ccnet_db="${SEAFILE_MYSQL_DB_CCNET_DB_NAME:-ccnet_db}"
seafile_db="${SEAFILE_MYSQL_DB_SEAFILE_DB_NAME:-seafile_db}"
seahub_db="${SEAFILE_MYSQL_DB_SEAHUB_DB_NAME:-seahub_db}"

docker exec "$db" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mariadb-dump -uroot --single-transaction --quick --routines --databases "$@"' sh "$ccnet_db" "$seafile_db" "$seahub_db" | gzip > "$partial"
mv "$partial" "$final"

# No --delete, so older dumps stay restorable.
rsync -a --exclude '/logs' "$data_dir/seafile/" "$backup_dir/data/"

echo "Backup written to $final"
