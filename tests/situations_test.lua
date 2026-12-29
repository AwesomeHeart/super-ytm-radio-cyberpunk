-- Runs the real init.lua against a pretend game and a pretend ytm-radio.exe. From the repository root:
--   luajit tests/situations_test.lua
local INIT = 'dist/bin/x64/plugins/cyber_engine_tweaks/mods/YtmRadio/init.lua'
local C, D, N, F = 'PL_combat_00000', 'PL_drive_000000', 'PL_night_000000', 'PL_foot_0000000'
local source = assert(io.open(INIT, 'rb')):read('*a')
local failures = 0

local function world(opts)
    opts = opts or {}
    local w = { files = {}, events = {}, combat = 2, vitals = 0, hour = 12, scene = 1, t = 0, cmds = {}, opens = {},
        app = { playing = true, seq = 1, opened = '', tick = 0, works = true, old = opts.old } }
    local env = setmetatable({}, { __index = _G })
    env.print = function() end
    env.registerInput = function() end
    w.typed = {} -- what is typed into an input box: label -> text
    env.ImGui = setmetatable({
        Begin = function() return true end, CollapsingHeader = function() return true end,
        Button = function(label) return w.pressed == label end,
        Checkbox = function(_, v) return v, false end,
        InputText = function(label, v) return w.typed[label] or v, w.typed[label] ~= nil end,
        SliderInt = function(_, v) return v, false end, DragInt = function(_, v) return v, false end,
    }, { __index = function() return function() end end })
    env.registerForEvent = function(name, fn) w.events[name] = fn end
    env.io = { open = function(name, mode)
        if mode == 'r' then
            local text = w.files[name]
            return text and { read = function() return text end, close = function() end } or nil
        end
        return { write = function(_, text) w.files[name] = text end, close = function() end }
    end }
    local class = { activate = function(self, ch) self.channels[ch] = true end,
        deactivate = function(self, ch) self.channels[ch] = false end,
        updateVolume = function() end, tryUpdateUI = function() end }
    class.__index = class
    w.station = setmetatable({ channels = { [-1] = true }, volume = 1,
        metadata = { streamInfo = { streamURL = 'http://127.0.0.1:52848/stream.mp3' } } }, class)
    env.GetMod = function() return { radioManager = { radios = { w.station } } } end
    env.RadioExt = { SetVolume = function() end, Play = function() end, Stop = function() end, GetVersion = function() return 't' end }
    local psm = { Combat = 'Combat', Vitals = 'Vitals', SceneTier = 'SceneTier' }
    local bb = { GetInt = function(_, f) return ({ Combat = w.combat, Vitals = w.vitals, SceneTier = w.scene })[f] end }
    env.Game = {
        GetPlayer = function() return not w.loading and { GetEntityID = function() return 1 end } or nil end,
        GetSystemRequestsHandler = function() return { IsGamePaused = function() return w.menu == true end } end,
        GetAllBlackboardDefs = function() return { PlayerStateMachine = psm } end,
        GetBlackboardSystem = function() return { GetLocalInstanced = function() return bb end } end,
        GetMountedVehicle = function() return w.car and {} or nil end,
        GetTimeSystem = function() return { GetGameTime = function() return { Hours = function() return w.hour end } end } end,
    }
    w.files['situations.txt'] = opts.config or ('enabled=1\nwait=8\ncombat=%s\ndrive=%s\nnight=%s\nfoot=%s\n'):format(C, D, N, F)
    local chunk = assert(loadstring(source, '@init.lua'))
    setfenv(chunk, env)
    w.radio = chunk()
    w.events.onInit()

    -- the app: looks at cmd.txt every 0.2 s, needs 2 s to open a playlist, writes state.txt every 0.5 s
    local lastCmd, nextCmd, nextState = nil, 0, 0
    local function app()
        local a = w.app
        if w.appClosed then return end
        if w.t >= nextCmd then
            nextCmd = w.t + 0.2
            local text = w.files['cmd.txt']
            if text and text ~= lastCmd then
                lastCmd = text
                local cmd = text:match('^[^:]*:[^:]*:(.*)$')
                w.cmds[#w.cmds + 1] = cmd
                local id = cmd:match('^open ([%w_-]+);$')
                if id then
                    w.opens[#w.opens + 1] = { id = id, t = w.t }
                    a.opened, a.playing, a.opening = '', false, a.works and { id = id, t = w.t + 2 } or nil
                    a.held = false
                elseif cmd == 'pause' then a.playing, a.held = false, true
                elseif cmd == 'play' then a.playing, a.held = true, false end
            end
        end
        if a.opening and w.t >= a.opening.t then
            a.opened, a.playing, a.seq, a.opening = a.opening.id, not a.held, a.seq + 1, nil
        end
        if w.t >= nextState then
            nextState, a.tick = w.t + 0.5, a.tick + 1
            w.files['state.txt'] = table.concat({ 'v1', a.playing and 1 or 0, a.seq, 'T', 'A', '', 1, 0, a.tick, 1,
                not a.old and a.opened or nil }, '\t')
        end
    end
    function w.run(seconds, set)
        for k, v in pairs(set or {}) do w[k] = v end
        for _ = 1, math.floor(seconds * 20 + 0.5) do
            w.t = w.t + 0.05
            app()
            w.events.onUpdate(0.05)
        end
    end
    return w
end

local function names(w)
    local short, out = { [C] = 'C', [D] = 'D', [N] = 'N', [F] = 'F' }, {}
    for _, o in ipairs(w.opens) do out[#out + 1] = short[o.id] or '?' end
    return table.concat(out)
end
local function check(name, got, want)
    local ok = got == want
    if not ok then failures = failures + 1 end
    print((ok and 'PASS  ' or 'FAIL  ') .. name .. (ok and '' or ('  got ' .. tostring(got) .. ', want ' .. tostring(want))))
end

local w = world(); w.run(6)
check('on foot at the start', names(w), 'F')
local t0 = w.t; w.run(6, { combat = 1 })
check('1. fight starts: combat', names(w), 'FC')
check('   within 2 s', w.opens[2].t - t0 <= 2, true)
t0 = w.t; w.run(7, { combat = 2 }); check('2. nothing yet 7 s after the fight', names(w), 'FC')
w.run(6); check('   then on foot again', names(w), 'FCF')
check('   8 to 9.5 s after the fight', w.opens[3].t - t0 >= 7.9 and w.opens[3].t - t0 <= 9.5, true)

w = world(); w.run(6); w.run(10, { combat = 1 })
for _ = 1, 5 do w.run(4, { combat = 2 }); w.run(3, { combat = 1 }) end
check('3. gaps of 4 s in a fight', names(w), 'FC')
w = world(); w.run(6); for _ = 1, 8 do w.run(0.5, { combat = 1 }); w.run(2, { combat = 2 }) end
check('   half-second blips are no fight', names(w), 'F')
w = world(); w.run(6); w.run(20, { combat = 3 }); check('4. sneaking is no fight', names(w), 'F')
w = world(); w.run(6); w.run(12, { car = true }); w.run(12, { car = false }); check('5. drive by day, get out', names(w), 'FDF')
w = world(); w.run(6, { hour = 23 }); w.run(12, { car = true }); check('6. drive at night', names(w), 'FN')
w = world(); w.run(6, { car = true, hour = 19 }); w.run(30, { hour = 20 }); check('7. 20:00 while driving: song goes on', names(w), 'D')
w.app.seq = w.app.seq + 1; w.run(4); check('   next song: night', names(w), 'DN')
w.run(10, { hour = 6 }); w.app.seq = w.app.seq + 1; w.run(4); check('   and day again', names(w), 'DND')
w = world(); w.run(6); for _ = 1, 4 do w.run(3, { car = true }); w.run(3, { car = false }) end
check('8. in and out of the car', names(w), 'F')
w = world(); w.run(8, { car = true }); w.run(10, { combat = 1 }); w.run(14, { combat = 2 }); check('9. fight from a car', names(w), 'DCD')
w = world(); w.run(6); w.run(6, { combat = 1 }); w.run(2, { combat = 2 }); w.run(60, { menu = true })
check('10. pause menu freezes the wait', names(w), 'FC')
w.run(3, { menu = false }); check('    still waiting', names(w), 'FC'); w.run(7); check('    then on foot', names(w), 'FCF')
check('    and it plays', w.app.playing, true)
w = world(); w.run(6); w.run(1.7, { combat = 1 }); w.run(20, { menu = true })
check('    menu opened mid-switch: music pauses', w.app.playing, false)
w.run(4, { menu = false }); check('    and plays after it', w.app.playing, true)
w = world(); w.run(6); w.run(6, { combat = 1 }); w.run(12, { vitals = 1 }); w.run(5, { loading = true })
w.run(6, { loading = false, vitals = 0, combat = 2 }); check('11. death and reload', names(w), 'FCF')
w = world(); w.run(6); w.station:deactivate(-1); w.run(20, { combat = 1 }); check('12. radio off: nothing is forced', names(w), 'F')
w.station:activate(-1); w.run(6); check('    catches up when it is on', names(w), 'FC')
w = world({ config = 'enabled=0\ncombat=' .. C .. '\nfoot=' .. F .. '\n' }); w.run(6); w.run(8, { combat = 1 })
check('13. setting off', names(w), '')

w = world(); w.run(6); w.app.playing = false; w.run(10, { combat = 1 }); check('you paused the music: left alone', names(w), 'F')
w = world(); w.run(6); w.app.seq = 50; w.run(30); check('your own pick stays', names(w), 'F')
w = world({ config = 'enabled=1\ncombat=' .. C .. '\nfoot=' .. F .. '\n' }); w.run(6); w.run(12, { car = true }); w.run(12, { car = false })
check('empty box: no switch', names(w), 'F')
w = world(); w.app.opened = F; w.run(8); check('already on after a restart: not reopened', names(w), '')
w = world({ old = true }); w.run(6); w.run(6, { combat = 1 }); check('original exe: no commands', #w.cmds, 0)
w = world(); w.app.works = false; w.run(90); check('will not open: two tries, then stops', names(w), 'FF')
w = world(); w.run(6); w.run(10, { appClosed = true, combat = 1 }); check('player closed: quiet', names(w), 'F')
w.app.opened = ''; w.run(6, { appClosed = false }); check('player started again: catches up', names(w):sub(-1), 'C')

w = world({ config = 'enabled=0\n' }); w.radio.openPlaylist(C); w.radio.openPlaylist(D); w.run(2)
check('two commands at once: none is lost', names(w), 'CD')

w = world({ config = 'enabled=0\n' }); w.run(2); w.events.onOverlayOpen()
w.typed['##link_combat'] = 'https://music.youtube.com/playlist?list=' .. C; w.events.onDraw(); w.typed = {}
check('settings window: a pasted link is saved', w.files['situations.txt']:match('combat=([^\n]*)'), C)
w.pressed = 'Play now##combat'; w.events.onDraw(); w.pressed = nil; w.run(1); check('settings window: Play now', names(w), 'C')
w = world({ old = true }); w.run(2); w.events.onOverlayOpen(); check('settings window with the original exe', pcall(w.events.onDraw), true)

local R = world().radio
check('link', R.playlistId(' https://music.youtube.com/playlist?list=PLexample0123456789-_abc&si=x '), 'PLexample0123456789-_abc')
check('watch link', R.playlistId('https://music.youtube.com/watch?v=abc&list=PLexample012'), 'PLexample012')
check('not a link', R.playlistId("PL');alert(1)//"), nil)
check('night 20 to 6', table.concat({ tostring(R.isNight(20, 20, 6)), tostring(R.isNight(5, 20, 6)), tostring(R.isNight(6, 20, 6)) }, ' '), 'true true false')
w = world(); w.radio.saveSituations(); local saved = w.files['situations.txt']
w = world({ config = saved }); check('settings survive a save', w.radio.situationsText(), saved)

print(failures == 0 and 'ALL PASSED' or (failures .. ' FAILED'))
return failures
