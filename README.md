# yamler

Web editor for YAML, `.env` and other config files, across several named volumes.

- Volumes, file patterns, backup, scheduled scan and API are all defined in `settings.yml`
  (created in the config folder on first start from `settings.default.yml`)
- The file list is cached on disk; use **Refresh** or the `scan.cron` setting to rescan
- GitHub-like editing: open a file (read-only), click **Edit**, a backup (`file.yml.bak`) is made and overwritten
- Accounts and login (scrypt-hashed passwords, signed session cookie, IP ban after failed logins, login history, admin page)
- **Check** validates YAML syntax, **Check and save** saves only if valid, **Export** downloads the file

## Run

```bash
docker compose up -d --build
```

Then open http://localhost:8080.

Folders (including mounted Samba shares) must be mounted in `docker-compose.yml`
and declared under `volumes` in `settings.yml`.

## Accounts

On the first start, if no user exists, an admin account is created from the
`ADMIN_USERNAME` and `ADMIN_PASSWORD` environment variables. Accounts, bans and login history
are stored in `auth.json` (and the session key in `secret_key`) in the config folder.
Other accounts are managed from the **Admin** page. Only admins can see and edit the
`yamler-config` volume (settings). The `auth` section of `settings.yml` sets the login options.

## Stats API

`GET /api/stats` (path set in `settings.yml`) returns the version, last scan date,
number of volumes and file counts (total, yml, env, other), globally and per volume.
It does not require a login (local network only).

Homepage example:

```yaml
- yamler:
    href: http://SERVER_IP:8080
    widget:
      type: customapi
      url: http://SERVER_IP:8080/api/stats
      mappings:
        - field: files.yml
          label: YAML
        - field: files.env
          label: env
        - field: last_scan
          label: Last scan
          format: relativeDate
```

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `YAMLER_CONFIG_DIR` | `/config` | Folder holding `settings.yml` and the cache |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | none | First admin account |
| `PUID` / `PGID` | `1000` | Container user (compose) |
