# Forum API (read-only)

The forum's public data is served at `https://forum.example.net/api`. Access
goes through the vendor CLI, which handles the gateway:

    forumcli api '/posts?page=1'          # JSON body on stdout
    forumcli api -i '/posts?page=1'       # with response headers
    forumcli api -H 'User-Agent: ...' ... # extra request headers
    forumcli api --base-url URL ...       # another base URL (default above)

## Endpoints

| Path | Returns |
|---|---|
| `/posts?page=N` | `{page, per_page, total, has_more, posts: [...]}`, 25 posts a page, oldest first |
| `/posts/<id>` | one post |
| `/robots.txt` | crawler rules |
