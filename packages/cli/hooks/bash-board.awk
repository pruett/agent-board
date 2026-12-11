# The claude harness's Bash hook (PreToolUse): a session reaches the board only through
# agent-board. Reads the tool call's JSON on stdin, takes tool_input.command alone, splits it
# into commands as sh does (quotes, escapes, heredocs, $(...) and backticks, sh -c and eval
# strings), and exits 3 (deny) when a command runs vb, or runs curl/wget/xh/http(ie), or fetch(
# in bun/node/deno code, with /api/board, BOARD_URL or BOARD_TOKEN in the command; 0 (allow)
# otherwise. Quoted text, heredoc bodies and search patterns are words, never commands.
# Plain POSIX awk (macOS and Linux) and no single quote, so it fits in sh -c '...'.
# The template config.toml (packages/cli/template/config.toml) carries this file verbatim: bun packages/cli/scripts/bash-hook.ts writes it.
BEGIN { SQ = sprintf("%c", 39); NL = "\n" }
{ IN = IN $0 NL }
END {
  if (!json()) exit 3
  qn = 1; Q[1] = CMD
  for (qi = 1; qi <= qn; qi++) { if (qi > 400) exit 3; lex(Q[qi]) }
  if (VB) exit 3
  if (NET && CMD ~ /\/api\/board|BOARD_URL|BOARD_TOKEN/) exit 3
  exit 0
}
# tool_input.command, decoded, into CMD; 0 when there is none.
function json(   i, n, c, d, s, j, found) {
  n = length(IN); d = 0; found = 0
  for (i = 1; i <= n; i++) {
    c = substr(IN, i, 1)
    if (c == "{" || c == "[") { d++; K[d] = (c == "[") ? "[" : ""; continue }
    if (c == "}" || c == "]") { d--; continue }
    if (c != "\"") continue
    s = ""
    for (i++; i <= n; i++) {
      c = substr(IN, i, 1)
      if (c == "\"") break
      if (c == "\\") {
        i++; c = substr(IN, i, 1)
        if (c == "n") s = s NL
        else if (c == "t") s = s "\t"
        else if (c == "r" || c == "b" || c == "f") s = s " "
        else if (c == "u") { s = s uni(substr(IN, i + 1, 4)); i += 4 }
        else s = s c
      } else s = s c
    }
    if (i > n) return 0
    for (j = i + 1; j <= n && substr(IN, j, 1) ~ /[ \t\r\n]/; j++) ;
    if (substr(IN, j, 1) == ":") K[d] = s
    else if (d == 2 && K[1] == "tool_input" && K[2] == "command") { CMD = s; found = 1 }
  }
  return found
}
function uni(h,   k, c, v) {
  v = 0
  for (k = 1; k <= 4; k++) {
    c = index("0123456789abcdef", tolower(substr(h, k, 1)))
    if (!c) return "?"
    v = v * 16 + c - 1
  }
  if (v == 9 || v == 10) return sprintf("%c", v)
  if (v >= 32 && v < 127) return sprintf("%c", v)
  return "?"
}
function push(x) { qn++; Q[qn] = x }
# A new simple command starts.
function reset() { POS = 0; WR = 0; SH = 0; IP = 0; DC = 0; EV = 0; EX = 0; SK = 0; SUB = 0; RD = 0 }
# One script: words, operators and heredocs; command substitutions and sh -c strings are queued.
function lex(s,   c, e) {
  S = s; N = length(s); P = 1; W = ""; IW = 0; HD = ""; HP = 0; reset()
  while (P <= N) {
    c = substr(S, P, 1)
    if (c == " " || c == "\t" || c == "\r") { fin(); P++ }
    else if (c == NL) { fin(); reset(); P++; bodies() }
    else if (c == "#" && !IW) { while (P <= N && substr(S, P, 1) != NL) P++ }
    else if (c == "\\") { if (substr(S, P + 1, 1) != NL) { W = W substr(S, P + 1, 1); IW = 1 } P += 2 }
    else if (c == SQ) {
      e = index(substr(S, P + 1), SQ); if (!e) e = N - P + 1
      W = W substr(S, P + 1, e - 1); IW = 1; P += e + 1
    }
    else if (c == "\"") dq()
    else if (c == "`") { e = tick(P + 1); push(substr(S, P + 1, e - P - 1)); W = W "_"; IW = 1; P = e + 1 }
    else if (c == "$" && substr(S, P + 1, 1) == "(") { e = paren(P + 2); push(substr(S, P + 2, e - P - 2)); W = W "_"; IW = 1; P = e + 1 }
    else if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")") { fin(); reset(); P++ }
    else if (c == "<" || c == ">") redirect()
    else { W = W c; IW = 1; P++ }
  }
  fin(); bodies()
}
function dq(   c, e) {
  P++; IW = 1
  while (P <= N) {
    c = substr(S, P, 1)
    if (c == "\"") { P++; return }
    if (c == "\\") {
      c = substr(S, P + 1, 1)
      if (c != NL) { if (c != "$" && c != "`" && c != "\"" && c != "\\") W = W "\\"; W = W c }
      P += 2; continue
    }
    if (c == "`") { e = tick(P + 1); push(substr(S, P + 1, e - P - 1)); W = W "_"; P = e + 1; continue }
    if (c == "$" && substr(S, P + 1, 1) == "(") { e = paren(P + 2); push(substr(S, P + 2, e - P - 2)); W = W "_"; P = e + 1; continue }
    W = W c; P++
  }
}
# The closing backtick from k, or past the end.
function tick(k,   c) {
  for (; k <= N; k++) { c = substr(S, k, 1); if (c == "\\") k++; else if (c == "`") return k }
  return N + 1
}
# The ) closing a $( whose contents start at k, or past the end.
function paren(k,   c, d, e) {
  d = 1
  for (; k <= N; k++) {
    c = substr(S, k, 1)
    if (c == "\\") k++
    else if (c == SQ) { e = index(substr(S, k + 1), SQ); if (!e) return N + 1; k += e }
    else if (c == "\"") { for (k++; k <= N && substr(S, k, 1) != "\""; k++) if (substr(S, k, 1) == "\\") k++ }
    else if (c == "(") d++
    else if (c == ")") { d--; if (d == 0) return k }
  }
  return N + 1
}
# < > and friends: the next word is a file (or a heredoc's delimiter), not a command.
function redirect(   c) {
  if (IW && W ~ /^[0-9]+$/) { W = ""; IW = 0 } else fin()
  if (substr(S, P, 3) == "<<<") { RD = 1; P += 3; return }
  if (substr(S, P, 3) == "<<-") { HP = 2; P += 3; return }
  if (substr(S, P, 2) == "<<") { HP = 1; P += 2; return }
  if (substr(S, P + 1, 1) == "(") { P++; return }
  P++
  while (P <= N && (c = substr(S, P, 1)) ~ /[<>&|]/) P++
  RD = 1
}
function fin() { if (IW) word(W); W = ""; IW = 0 }
function word(w) {
  if (HP) { HD = HD w SUBSEP (HP - 1) SUBSEP (SH ? 1 : IP ? 2 : 0) SUBSEP; HP = 0; return }
  if (RD) { RD = 0; return }
  if (SK) return
  if (!POS) {
    if (w ~ /^[A-Za-z_][A-Za-z0-9_]*[+]?=/) return
    if (w ~ /^([{]|!|then|do|else|elif|if|while|until)$/) return
    if (w ~ /^([}]|fi|done|esac)$/) { reset(); return }
    if (w ~ /^(for|select|case|function|in)$/) { SK = 1; return }
    POS = 1; cand(w); return
  }
  POS++
  if (DC) { DC = 0; push(w); return }
  if (EV) push(w)
  if (SUB && POS == 2 && w ~ /^(x|dlx|exec)$/) { WR = 1; return }
  if (SH && w ~ /^-[A-Za-z]*c[A-Za-z]*$/) { DC = 1; return }
  if (IP && index(w, "fetch(")) NET = 1
  if (w ~ /^-(exec|execdir|ok|okdir)$/) { EX = 1; return }
  if (WR || EX) { EX = 0; cand(w) }
}
# A word that is run: vb, an HTTP client, a shell, a JS runtime, or a command that runs the rest.
function cand(w,   b) {
  b = w; sub(/.*\//, "", b)
  if (b == "vb") VB = 1
  if (b ~ /^(curl|wget|xh|xhs|http|https|httpie)$/) NET = 1
  if (b ~ /^(sh|bash|zsh|dash|ksh|mksh|fish)$/) SH = 1
  if (b ~ /^(bun|node|nodejs|deno|tsx)$/) IP = 1
  if (b ~ /^(bun|pnpm|npm|yarn)$/) SUB = 1
  if (b == "eval") EV = 1
  if (b ~ /^(env|command|builtin|exec|nohup|sudo|doas|time|nice|timeout|xargs|watch|stdbuf|caffeinate|setsid|unbuffer|bunx|npx|pnpx)$/) WR = 1
}
# After a newline: the heredoc bodies it ends; a shell reading one runs it, so it is a script.
function bodies(   a, n, k, l, e, body) {
  if (HD == "") return
  n = split(HD, a, SUBSEP); HD = ""
  for (k = 1; k + 2 <= n; k += 3) {
    body = ""
    while (P <= N) {
      e = index(substr(S, P), NL); if (!e) e = N - P + 2
      l = substr(S, P, e - 1); P += e
      if (a[k + 1] == 1) sub(/^\t+/, "", l)
      if (l == a[k]) break
      body = body l NL
    }
    if (a[k + 2] == 1) push(body)
    if (a[k + 2] == 2 && index(body, "fetch(")) NET = 1
  }
}
