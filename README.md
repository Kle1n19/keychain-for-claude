# Keychain SSH Keys

Keeps API keys (Hugging Face, W&B, OpenAI and others) in your computer's keychain and sends them to your SSH machines when you approve.

This plugin is an attempt to implement the Credentials section from Claude Science.

## Install

In Claude Code, run:

```
/plugin marketplace add Kle1n19/keychain-for-claude
/plugin install keychain-ssh-keys@kle1n19-plugins
```

## Use

- Say "open my keys" to add a key, and "sync my machines" to update the machine list.
- A card asks you before a key goes to a machine for the first time. "Always allow" lets later sends happen without asking.
- The screen and the card open in the chat where the app can show them, and otherwise in your browser.
- `keys run NAME -- command` uses a key in your own terminal.

## What it runs, stores and sends

- A local Node.js server (`server/index.js`) runs on your computer.
- Key values are stored in your system keychain. Key names, machines and approvals are stored in `~/.config/claude-keys`.
- When the screen can't be shown in the chat, the server serves it on `127.0.0.1` and opens your browser.
- An approved key is sent over SSH to the machine you chose and written to a file in `~/.claude-keys` there.
- The `keys` command is added to your computer only when you press the install button on the keys screen.

## Requirements

Linux, Node.js 18.11 or later, and `secret-tool` (`sudo apt install libsecret-tools`). macOS is untested and Windows isn't supported.

## How keys are protected

- **No tool returns a key.** Claude can list key names and approvals, but the plugin never gives it a value.
- **Keys stay out of the chat.** You type them on the keys screen. In the chat panel, what you type is encrypted to a key held on your computer. The browser screen is served only on `127.0.0.1` and opens with a one-time code.
- **Keychain storage.** Values are kept in your system keychain. The plugin's own files hold key names, machines and approvals.
- **You approve.** Each key is approved per machine, on a card or the keys screen. An approval stops working if the machine's SSH user, host or port changes.
- **Careful sending.** Values go over SSH through standard input, not command arguments, with strict host key checking and no agent forwarding. On the machine, only your account can read the files.
- **A record.** Each send is written to `activity.log` in `~/.config/claude-keys`, and the plugin asks your system to show a notification.

## Limits

These protections reduce leaks but can't rule them out. This is not a sandbox.

- Claude is told not to read or print keys, but any command it runs on a machine that has a key could still read it. If Claude can run commands on your own computer, it could reach the keychain too.
- Loading `env.sh` gives a command every key sent to that machine, not only one.
- Everyone who shares the account on a machine can read the keys there.
- Deleting a key here doesn't delete copies already sent.

## License

MIT
