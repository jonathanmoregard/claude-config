---
name: writing-shell-in-nix
description: Use when writing or editing a shell script that lives in a .nix file — pkgs.writeShellApplication, writeShellScript, writeShellScriptBin, writeScriptBin, runCommand, a systemd service's script/preStart/ExecStart, a home-manager activation entry — or when about to type `text = ''` with bash after it.
---

# Writing shell in Nix

A shell body of 3 or more lines goes in its own `.sh` file next to the `.nix`
file. The `.nix` file reads it. One- and two-liners stay inline.

## Reading the file

| Script needs | Write |
|---|---|
| Only tools | `runtimeInputs = [ pkgs.rsync pkgs.libnotify ];` plus `text = builtins.readFile ./backup.sh;` and call `rsync` by name |
| Nix values (store paths, ports, generated lists) | `@name@` placeholders in the `.sh`, filled at eval time (below) |
| Runtime values (paths that change, user input) | script arguments or `Environment=` / env vars |

Prefer `runtimeInputs` and arguments; use placeholders only for what must come
from Nix.

## Placeholders

If the repo has `lib/script.nix`, use it:

```nix
text = import ../lib/script.nix ./backup.sh {
  dest = cfg.destination;        # @dest@ in backup.sh
  rules = ./rsync-filter.txt;    # copied to the store, like "${./rsync-filter.txt}"
};
```

Otherwise inline the same thing:

```nix
text = builtins.replaceStrings [ "@dest@" ] [ "${cfg.destination}" ]
  (builtins.readFile ./backup.sh);
```

Write each value as `"${value}"` so it interpolates exactly as `${...}` in a
`''` string would. Never pass a `pkgs.replaceVars` / `substituteAll` result to
`builtins.readFile`: that is import-from-derivation.

Put a placeholder only where a shell word may stand. In arithmetic, a `case`
pattern or `exit N`, assign it first:

```bash
ttl_days=@ttlDays@
cutoff=$(( now - ttl_days * 86400 ))
```

## The .sh file

- `writeShellApplication`, `writeShellScript(Bin)`, `runCommand`, systemd
  `script` and activation entries supply the interpreter: no shebang. Make sure
  the repo root has a `.shellcheckrc` containing `shell=bash`; add it if
  missing.
- `writeScript` / `writeScriptBin` do not: keep the shebang line in the `.sh`
  (`#!@bash@/bin/bash` with `bash = pkgs.bash;`).
- Name it after the program: `name = "backup-documents"` → `backup-documents.sh`.
- In a flake, `git add` the new `.sh` before evaluating: flakes see only
  tracked files.
- `writeShellApplication` already shellchecks the text at build time; run
  `shellcheck` on the `.sh` before building.

## Common mistakes

| Mistake | Fix |
|---|---|
| Copying a neighbour's inline `''` script | Outline yours; the rule holds even where older code is inline |
| `''${var}` escapes carried into the `.sh` | Plain `${var}` in the `.sh`; only Nix strings need `''$` |
| `"${pkgs.jq}/bin/jq"` placeholders for every tool | Put the tool in `runtimeInputs` |
| Placeholder in `$(( ))` | Assign to a variable first |
