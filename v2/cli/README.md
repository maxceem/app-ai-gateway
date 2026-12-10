# App AI Gateway CLI, version 2

`agw` manages an [App AI Gateway](https://appaigateway.com/) v2 from a
terminal or a coding agent: providers, apps, their keys, limits and end
users. It needs Node.js 22.19 or newer.

## Sign in

```sh
agw account login
```

This opens your browser to approve the sign-in; on a machine without a
browser, add `--device` and follow the instructions.

If you self-host the gateway, first set the URL of your console:

```sh
agw deployment connect --url https://console.example.com
```

## Commands

List every command:

```sh
agw --help
```

Add an OpenAI provider:

```sh
# Type the key in a hidden prompt
agw provider add --type openai

# Or type the key in your browser, so it never passes through the terminal
agw provider add --type openai --browser
```

Add an iOS app. Your browser opens to make its first key:

```sh
agw app add --type ios --name "My App" --team-id ABCDE12345 --bundle-id com.example.app
```

Add a server app. Your browser opens to make its first key:

```sh
agw app add --type server --name "Backend"
```

Update an app, for example to turn it off:

```sh
agw app update <app> --status disabled
```

Save an app's stored conversations into a folder:

```sh
agw app conversations <app> --from 2026-11-01 --media
```

List your apps:

```sh
agw app list
```

Add `--json` to any command to get one JSON document back, which suits
agents and scripts.

The [CLI guide](https://docs.appaigateway.com/automation/cli/) covers every
command.

## Self-host the gateway

Install a gateway on your Cloudflare account:

```sh
agw deployment setup --name my-gateway --email you@example.com
```

Update your self-hosted gateway to the latest version, after installing the
latest `agw`:

```sh
agw deployment update --name my-gateway
```

Read [Deploy to Cloudflare](https://docs.appaigateway.com/self-hosting/deploy-to-cloudflare/)
before you install, and [Updating](https://docs.appaigateway.com/self-hosting/updating/)
before you update.
