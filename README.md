# Keychain SSH Keys

Keeps API keys (Hugging Face, W&B, OpenAI and others) in your computer's keychain and sends them to your SSH machines when you approve.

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

## Limits

A key sent to a machine is a file that everyone who shares that account can read. Commands Claude runs on that machine could read it too. Deleting a key here doesn't delete copies already sent.

## License

MIT
