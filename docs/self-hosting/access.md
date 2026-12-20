# Reaching your server

The reader has no login in self-hosted mode: anyone who reaches it can read and change the library. So
it listens on `127.0.0.1` only and something in front decides who gets through. It also refuses requests
whose `Host` is not one it knows (a defence against DNS rebinding from websites you visit): `localhost`,
IP addresses and `*.ts.net` are always allowed; add others with `READER_ALLOWED_HOSTS`.

## Tailscale (recommended)

Only your devices, no ports opened, HTTPS certificates handled for you:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8787
```

Open `https://<machine>.<tailnet>.ts.net` from any device on your tailnet. To share with someone,
share the machine with them in the Tailscale admin console.

## A reverse proxy and your own domain

Only do this behind something that authenticates, because the reader itself will not: Cloudflare Access,
Authelia, oauth2-proxy, or at least HTTP basic auth. Example with Caddy (automatic HTTPS):

```caddy
reader.example.com {
    basic_auth {
        you $2a$14$...        # caddy hash-password
    }
    reverse_proxy 127.0.0.1:8787 {
        flush_interval -1     # AI job progress is streamed (SSE)
    }
}
```

and in `deploy/.env`:

```sh
READER_ALLOWED_HOSTS=reader.example.com
```

The proxy must allow uploads of at least 64 MB (Caddy and Traefik do by default; nginx needs
`client_max_body_size 64m;`) and must not buffer `/api/v1/jobs/*/events`.
