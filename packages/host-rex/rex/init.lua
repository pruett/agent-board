-- Agent Board for Rex: what needs you, from the command palette.
--
-- Load it from Rex's config (~/.config/rex/init.lua):
--
--   dofile("/path/to/agent-board/packages/host-rex/rex/init.lua").setup()
--
-- or, with the command somewhere else:
--
--   dofile(".../init.lua").setup({ bin = { "/path/to/agent-board" } })
--
-- and `commands = false` in those options leaves out the one-per-command actions below.
--
-- Every command, one action each ("Agent Board: project new", ...), from `agent-board palette`
-- when the config loads; see M.commands. Then two of its own:
--   Agent Board: Needs You…  picks from the questions waiting on you and the agents
--                            whose terminals are blocked or failed. A question opens in
--                            full in a new tab (`agent-board question <task>`: who asks,
--                            the whole question and its thread, scrollable), where `a`
--                            answers it under a response id, posted to the board once;
--                            an agent shows its terminal.
--   Agent Board: Open Map    focuses the HQ map, opening HQ first when the map is gone.
--
-- The always-on part needs nothing here: the map reports one blocked record per
-- question (OSC 7501), so each shows in Rex's Activity list and can badge the Dock.

local M = {}

local HOME = os.getenv("HOME") or ""
-- agent-board calls rex, which lives inside the Rex app, not on the usual PATH.
local DEFAULT_PATH = table.concat({
  HOME .. "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS",
  HOME .. "/.local/bin",
  HOME .. "/.bun/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
}, ":")

local function trim(text)
  return ((text or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

function M.setup(opts)
  opts = opts or {}
  local bin = opts.bin or { HOME .. "/.local/bin/agent-board" }
  if type(bin) == "string" then bin = { bin } end
  local env = { PATH = opts.path or DEFAULT_PATH, HOME = HOME }

  local function argv(...)
    local out = {}
    for _, part in ipairs(bin) do out[#out + 1] = part end
    for _, part in ipairs({ ... }) do out[#out + 1] = part end
    return out
  end

  -- Runs agent-board; its stdout, or raises with the first line it gave as the reason.
  local function run(timeout, ...)
    local result = rex.exec(argv(...), { env = env, timeout = timeout })
    if result == nil then error("agent-board: couldn't start " .. tostring(bin[1]), 0) end
    if not result.ok then
      local why = trim(result.stderr)
      if why == "" then why = trim(result.stdout) end
      error("agent-board: " .. (why:match("[^\n]+") or "exited with an error"), 0)
    end
    return result.stdout or ""
  end

  local function open_map()
    run(120, "needs-you", "--map")
  end

  -- Runs `agent-board <words>` in a new tab that stays open: a question's detail, read and answered there.
  local function open_tab(label, words)
    local made, err = rex.session.new_window{
      window_label = label,
      layout = rex.layout.block{
        flavor = "com.superlogical.terminal.shell",
        options = { command = argv((table.unpack or unpack)(words)), cwd = HOME, exit = { on_completion = false } },
      },
    }
    if made == nil then error("agent-board: couldn't open a tab for " .. label .. ": " .. tostring(err), 0) end
  end

  rex.action{
    name = "agent_board_needs_you",
    title = "Agent Board: Needs You…",
    description = "The questions waiting on you and the agents blocked on you. Pick a question to"
      .. " read it in full and answer it (under a response id, posted to the board once), or an agent to show its terminal.",
    category = "Agent Board",
    keywords = "agent board needs you attention blocked question answer inbox owner waiting",
    run = function()
      local ok, rows = pcall(rex.json.decode, run(30, "needs-you"))
      if not ok or type(rows) ~= "table" then error("agent-board: needs-you printed something that isn't a list", 0) end
      local picked = rex.ui.pick{
        title = "Needs you",
        placeholder = "Pick a question to read and answer, or an agent to show",
        items = rows,
      }
      if type(picked) == "table" then picked = picked.id end
      if type(picked) ~= "string" then return end
      if picked == "map" then return open_map() end
      local kind, id = picked:match("^(%a):(.+)$")
      if kind == "q" then
        local words = { "question", id }
        for _, row in ipairs(rows) do
          if row.id == picked and type(row.open) == "table" then words = row.open end
        end
        return open_tab("❓ #" .. id, words)
      end
      if kind == "a" then
        run(15, "needs-you", "--show", id)
      end
    end,
  }

  rex.action{
    name = "agent_board_map",
    title = "Agent Board: Open Map",
    description = "Focus the HQ map, opening HQ first when the map is gone.",
    category = "Agent Board",
    keywords = "agent board map hq orchestrator projects open show",
    run = open_map,
  }

  if opts.commands ~= false then M.commands(argv, env) end
end

-- Every other command, one action each: "Agent Board: project new" and so on. The list comes from
-- `agent-board palette`, read once when Rex loads its config (`rex config reload` after updating
-- agent-board). An action asks for the command's arguments and flags with Rex's own prompts, then
-- runs it in a new tab that stays open, so its output can be read and long-running commands
-- (runner, board serve) keep running there.

local SKIP = {} -- a value Rex's prompts never return for a real answer
local unpack = table.unpack or unpack

-- Asks for one argument or flag value: the text, SKIP when an optional one is left out, nil when
-- the prompt is dismissed.
local function ask(title, param)
  local hint = param.description or param.name
  if param.choices then
    local items = {}
    if not param.required then items[#items + 1] = { id = "-", title = "(leave out)" } end
    for _, choice in ipairs(param.choices) do items[#items + 1] = { id = "=" .. choice, title = choice } end
    local picked = rex.ui.pick{ title = title, placeholder = hint, items = items }
    if picked == nil then return nil end
    if picked == "-" then return SKIP end
    return picked:sub(2)
  end
  local text = rex.ui.input{
    title = title,
    placeholder = param.required and hint or (hint .. " (optional: Enter leaves it out)"),
  }
  if text == nil then return nil end
  text = trim(text)
  if text ~= "" then return text end
  if param.required then error("agent-board: " .. param.name .. " is required", 0) end
  return SKIP
end

local function words(text)
  local out = {}
  for word in text:gmatch("%S+") do out[#out + 1] = word end
  return out
end

-- The words after `agent-board` for one palette entry, or nil when a prompt was dismissed.
local function ask_command(cmd)
  local name = table.concat(cmd.path, " ")
  local flags, args = {}, {}

  for _, arg in ipairs(cmd.args or {}) do
    local value = ask(name .. ": " .. arg.name, arg)
    if value == nil then return nil end
    -- Positional: once one is left out, the ones after it can't be given.
    if value == SKIP then break end
    if arg.variadic then
      for _, word in ipairs(words(value)) do args[#args + 1] = word end
    else
      args[#args + 1] = value
    end
  end

  local optional = {}
  for _, flag in ipairs(cmd.flags or {}) do
    if flag.required then
      local value = ask(name .. ": --" .. flag.name, flag)
      if value == nil then return nil end
      flags[#flags + 1] = "--" .. flag.name
      flags[#flags + 1] = value
    elseif flag.name ~= "json" then
      optional[#optional + 1] = flag
    end
  end

  if #optional > 0 then
    local items = {}
    for _, flag in ipairs(optional) do
      items[#items + 1] = {
        id = flag.name,
        title = "--" .. flag.name .. (flag.type == "boolean" and "" or (" <" .. flag.type .. ">")),
        subtitle = flag.description,
      }
    end
    local picked = rex.ui.pick{
      title = name .. ": options",
      placeholder = "Tick any to add, or press Enter to run without",
      items = items,
      multiple = true,
    }
    if picked == nil then return nil end
    local chosen = {}
    for _, id in ipairs(picked) do chosen[id] = true end
    for _, flag in ipairs(optional) do
      if chosen[flag.name] and flag.type == "boolean" then
        flags[#flags + 1] = "--" .. flag.name
      elseif chosen[flag.name] then
        local value = ask(name .. ": --" .. flag.name .. (flag.variadic and " (several: separate with spaces)" or ""),
          { name = flag.name, description = flag.description, choices = flag.choices, required = true })
        if value == nil then return nil end
        -- A repeatable flag is given once per value: --after 12 --after 13.
        for _, word in ipairs(flag.variadic and words(value) or { value }) do
          flags[#flags + 1] = "--" .. flag.name
          flags[#flags + 1] = word
        end
      end
    end
  end

  local line = {}
  for _, list in ipairs({ cmd.path, flags, args }) do
    for _, word in ipairs(list) do line[#line + 1] = word end
  end
  return line
end

function M.commands(argv, env)
  local result = rex.exec(argv("palette"), { env = env, timeout = 15 })
  if result == nil or not result.ok then
    local why = result and trim(result.stderr ~= "" and result.stderr or result.stdout) or "couldn't start it"
    rex.log("warn", "agent-board: no command actions; `agent-board palette` failed: " .. (why:match("[^\n]+") or "no output"))
    return
  end
  local ok, commands = pcall(rex.json.decode, result.stdout)
  if not ok or type(commands) ~= "table" then
    rex.log("warn", "agent-board: no command actions; `agent-board palette` printed something that isn't a list")
    return
  end

  for _, cmd in ipairs(commands) do
    local name = table.concat(cmd.path, " ")
    local id = table.concat(cmd.path, "_"):gsub("%W", "_")
    rex.action{
      name = "agent_board_cmd_" .. id,
      title = "Agent Board: " .. name,
      description = cmd.description,
      category = "Agent Board",
      keywords = "agent board " .. name,
      run = function()
        local line = ask_command(cmd)
        if line == nil then return end
        local made, err = rex.session.new_window{
          window_label = "ab " .. name,
          layout = rex.layout.block{
            flavor = "com.superlogical.terminal.shell",
            options = { command = argv(unpack(line)), cwd = HOME, exit = { on_completion = false } },
          },
        }
        if made == nil then error("agent-board: couldn't open a tab for " .. name .. ": " .. tostring(err), 0) end
      end,
    }
  end
end

return M
