# Operations

## Everyday commands

```sh
git pull && docker compose up -d --build     # update to the latest version
docker compose logs -f app                   # application log
docker compose ps                            # container status
docker compose down                          # stop; data is kept
```

The administrator's **Server** page shows recent logs, disk, database and session figures, and administrator activity.

## Data

| Volume | Contents |
|---|---|
| `postgres-data` | The database |
| `app-data` | Uploaded files, logs and local backups |
| `config` | Generated secrets and video configuration |
| `caddy-data` | HTTPS certificates |

`docker compose down -v` deletes all of these permanently.

## Backups

An encrypted backup of the database and uploaded files is written every night at 03:00 (business time zone) and copied to `./backups` next to `compose.yaml`. Copy that folder to another machine or storage. Backups older than the retention period in Settings → Data are removed.

Backups are encrypted with `BACKUP_ENCRYPTION_KEY` from `/config/secrets.env`. Keep a copy of that key separately; without it a backup cannot be restored.

```sh
docker compose exec app cat /config/secrets.env                    # view the key
docker compose exec app node_modules/.bin/tsx scripts/backup.ts    # back up now
```

## Restore

Restore into an empty installation that uses the same `secrets.env`, before anyone signs in:

```sh
docker compose exec postgres psql -U lessonboard -d lessonboard -c "create database restored"
docker compose exec app sh -c 'RESTORE_DATABASE_URL=postgresql://lessonboard:<password>@postgres:5432/restored node_modules/.bin/tsx scripts/restore.ts /backups/<file>.enc'
```

The password is the one in `DATABASE_URL` in `/config/secrets.env`. The restore verifies every file in the backup before writing anything. It refuses a database that is not empty.
