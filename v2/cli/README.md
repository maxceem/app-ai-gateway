# App AI Gateway CLI, version 2

`agw` manages an [App AI Gateway](https://appaigateway.com/) v2 from a
terminal or a coding agent: providers, apps, their keys, limits and end
users. It needs Node.js 22.19 or newer.

agw 2 manages v2 gateways only. For a v1 gateway, keep using agw 1.x.

## Sign in

```sh
agw account login
```

With a browser on this machine, `agw` opens the console, you approve, and the
browser comes back to the terminal. Over SSH, without a display, or with
`--device`, it prints a link and a short code instead: open the link in any
browser, check the code matches, and approve. The sign-in renews itself;
`agw account logout` ends it. It is listed on the console's **Access** page,
where you can also revoke it.

For your own gateway, connect first:

```sh
agw deployment connect --url https://console.example.com
```

The URL is the gateway's console address. In CI and scripts, set
`AGW_MANAGEMENT_KEY` to a management key instead; nothing is stored then.

## Commands

```sh
agw --help                          # every command, including the gateway's
agw provider add --type openai      # the key goes in a hidden prompt
agw provider add --type openai --browser   # a person types the key in the console
agw app add --type ios --name "My App" --team-id ABCDE12345 --bundle-id com.example.app
agw app add --type server --name "Backend"  # its first key goes to a private file
agw app key add <app> --name ci             # another key, also to a private file
agw app update <app> --status disabled
agw app conversations <app> --from 2026-11-01 --media   # stored conversations, into a folder
agw app list
```

Most commands come from the gateway itself, as its tools, so a new gateway
release brings its commands without an `agw` update. `--json` prints one
document for agents and scripts.

What newer gateways promise to an installed `agw` is in
[COMPATIBILITY.md](./COMPATIBILITY.md).

## Run your own gateway

`agw` installs v2 on your Cloudflare account as three Workers:

- the gateway, `<name>`;
- the vault, `<name>-vault`, the only Worker that opens provider keys. Only it
  holds the vault's secrets;
- the relay, `<name>-relay`, for live sessions. It holds no secrets.

```sh
agw deployment setup --name my-gateway --email you@example.com
```

- It uses Wrangler, which reuses an earlier `wrangler login` or
  `CLOUDFLARE_API_TOKEN`. It opens a browser only when it finds neither.
- `--email` says who may sign up; separate several with commas.
- It deploys the vault first, then the database migrations and the gateway,
  then the relay. Then it checks each Worker's secrets by name, the health
  check and the relay.
- Your account's workers.dev subdomain must be on.
- If it stops halfway, run the same command again: it goes on from where it
  stopped.
- `--dry-run` shows what it would do and changes nothing.

Then open `https://<name>.<subdomain>.workers.dev/v2/`, sign up with that
email, and run `agw deployment connect --url` with the same address.

**Vault modes.**

- `local` (the default): `agw` makes the vault key and keeps a copy in a
  private file in its state folder. Back that file up: without it, stored
  provider keys cannot be opened if the vault Worker is lost.
- `kms`: the vault asks your own [cf-kms](https://github.com/maxceem/cf-kms)
  Worker instead. Pass `--vault-mode kms --kms-url <its address>`. The token
  comes from a hidden prompt, or from stdin with `--key-stdin` (then add
  `--yes`). `agw` hands it to Wrangler on stdin and never writes it to disk.
  Save one provider key afterwards: that is the real check that the vault
  reaches the KMS.

**Updates.**

```sh
agw deployment update --name my-gateway
```

This installs the release of this `agw` over the three Workers. Each Worker
keeps its variables, secrets, custom domains and `workers.dev` setting, and the
gateway its optional `CONVERSATIONS`, `EMAIL`, `MANAGEMENT_ANALYTICS` and
`ANALYTICS` bindings. If it stops halfway, run it again. It refuses:

- a v1 gateway. v2 is installed as new Workers beside it, and you move your
  apps;
- three Workers that are not one installation `agw` made;
- a gateway that holds a vault secret, a relay that holds any secret, or a
  vault that holds the other mode's secrets;
- a Worker with other bindings this release does not declare.

The gateway's code comes from one archive published with the GitHub release
that matches `agw --version`. It is checked against a SHA-256 built into
`agw` before anything is unpacked. On a machine with no route to GitHub,
download `gateway-<version>.tar.gz` elsewhere and pass it with
`--release-archive`.
