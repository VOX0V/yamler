# yamler

Éditeur web de fichiers `.yml` / `.yaml`.

- Scanne récursivement un dossier et affiche les fichiers YAML en arborescence
- Édition avec coloration syntaxique (CodeMirror 6), enregistrement par bouton ou `Ctrl+S`

## Lancer

```bash
docker compose up -d --build
```

Puis ouvrir http://localhost:8080.

`/home/srv` est monté dans le conteneur sur `/data` (voir `docker-compose.yml`).
Le dossier scanné se change avec la variable `YAML_ROOT`.

## Variables

| Variable | Défaut | Rôle |
|---|---|---|
| `YAML_ROOT` | `/data` | Dossier scanné et éditable |
| `PORT` | `8080` | Port d'écoute |
| `PUID` / `PGID` | `1000` | Utilisateur du conteneur (compose) |
