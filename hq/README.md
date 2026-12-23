# Terminal HQ

The owner watches the company from one Ghostty window: `tl up` opens the tmux session `toptepe`,
with Jarvis (Claude Code started with `--plugin-dir hq/panel`, so the HQ pane opens) on the left and the pixtuoid pixel office on the right.

- `panel/`: a Claude Code mod. Its pane shows the open task tree, what waits on the owner, escalations and
  quotas. It reads `tl list --json` every 3 s and `tl quota --json` every 5 min (interactive sessions only;
  a failed or malformed read keeps the last good view), and writes nothing.
  `/hq` opens the pane. Claude Code docks a pane it opens by itself only from 144 columns; once `/hq` has
  been typed it docks from 110. If the left tmux pane is narrower at first start, type `/hq` once. Test: `claude plugin test hq/panel`; check: `claude plugin validate hq/panel`.
- `ghostty/`: Ghostty config and the `toptepe-labs` theme (no keybind that types into the terminal: it could
  submit text into whatever program has focus).
- pixtuoid: the pixel office. Never run `pixtuoid serve` (it opens a network port).

## Setup (optional)

- Ghostty: link `ghostty/config` to `~/.config/ghostty/config` and `ghostty/themes/toptepe-labs` to
  `~/.config/ghostty/themes/toptepe-labs`. If you already have a config, copy the lines you want instead.
  Check: `ghostty +validate-config`.
- pixtuoid: `brew install pixtuoid`, then `pixtuoid connect` for each tool you use. Check: `pixtuoid doctor`.

