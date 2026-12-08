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
-- Two actions:
--   Agent Board: Needs You…  picks from the questions waiting on you and the agents
--                            whose terminals are blocked or failed. A question asks for
--                            your answer and sends it with `agent-board answer`, which
--                            logs it under a response id and posts it to the board once;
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

  -- The picked answer as text, or nil when the prompt was dismissed.
  local function picked_text(answer)
    if type(answer) == "table" then answer = answer.text or answer.value end
    if type(answer) ~= "string" then return nil end
    answer = trim(answer)
    if answer == "" then return nil end
    return answer
  end

  local function answer_question(task, question)
    local text = picked_text(rex.ui.input{
      title = "Answer #" .. task,
      placeholder = question or "Your answer",
    })
    if text == nil then return end
    local out = run(60, "answer", task, text)
    rex.log("info", "agent-board: " .. trim(out))
  end

  rex.action{
    name = "agent_board_needs_you",
    title = "Agent Board: Needs You…",
    description = "The questions waiting on you and the agents blocked on you. Pick a question to"
      .. " answer it (logged under a response id, posted to the board once), or an agent to show its terminal.",
    category = "Agent Board",
    keywords = "agent board needs you attention blocked question answer inbox owner waiting",
    run = function()
      local ok, rows = pcall(rex.json.decode, run(30, "needs-you"))
      if not ok or type(rows) ~= "table" then error("agent-board: needs-you printed something that isn't a list", 0) end
      local picked = rex.ui.pick{
        title = "Needs you",
        placeholder = "Pick a question to answer, or an agent to show",
        items = rows,
      }
      if type(picked) == "table" then picked = picked.id end
      if type(picked) ~= "string" then return end
      if picked == "map" then return open_map() end
      local kind, id = picked:match("^(%a):(.+)$")
      if kind == "q" then
        local question
        for _, row in ipairs(rows) do
          if row.id == picked then question = row.subtitle end
        end
        return answer_question(id, question)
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
end

return M
