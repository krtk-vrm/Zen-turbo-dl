# Zen Turbo DL

A Sine JS + CSS mod for Zen Browser that accelerates large HTTP/HTTPS file downloads by handing them off to a local `aria2` JSON-RPC daemon with multi-connection splitting.

## Prerequisites

Install `aria2` via Homebrew:

```bash
brew install aria2
```

Start the `aria2` JSON-RPC daemon before downloading:

```bash
aria2c --enable-rpc
```

Optional flags for a persistent local daemon:

```bash
aria2c --enable-rpc --rpc-listen-all=false --rpc-allow-origin-all=true
```

> If `aria2` is offline, Zen Turbo DL leaves Zen Browser's built-in download untouched.

## Installation (Sine)

1. Open Zen Browser and go to **Settings → Sine**.
2. Enable **Allow unofficial JS** (or JS mod execution) in Sine settings so `.uc.js` scripts are permitted.
3. Load this repository (`zen-turbo-dl`) in Sine using the local folder or repository URL.
4. Restart Zen Browser if prompted by Sine.

## Preferences

Configurable from **Settings → Sine → Zen Turbo DL**:

| Preference | Default | Description |
| --- | --- | --- |
| `mod.turbodl.rpcUrl` | `http://localhost:6800/jsonrpc` | Local `aria2` JSON-RPC endpoint URL |
| `mod.turbodl.minSizeMb` | `10` | Minimum known file size (in MB) to intercept |
| `mod.turbodl.connections` | `16` | Connections and splits per download (clamped 1–16) |
