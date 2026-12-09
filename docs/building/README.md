# FZK-Haus viewer: modules and the app object

`docs/building.html` holds the markup and the CSS (tokens, components, shell layout, one responsive block) and one
`<script type="module" src="building/main.js">`. Everything else is in this folder. All modules share one object, `app`
(`app.js`), also on `window.reteBuilding`. Frame: IFC world, metres, Z up, the same numbers as the GLB and `geo3:x/y/z`. No conversion.

The page is a dashboard: a top bar with five menus (View, Layers, Simulate, Tools, About), a rail of nine side panels (Explore, Display, Services, Sun,
Thermal, Weather, States, Materials, Queries), the viewport (one WebGL canvas, one or four panes), an inspector on the right, a bottom panel with nine tabs (Console,
Results, Validate, Graph, Thermal, Energy, Weather, Scenarios, Logs; it can dock on the right) and a status bar. The 3D side knows nothing about the shell and
the shell reaches the 3D side only through `app`. `API-viewport.md` documents the rendering side (layouts, sections, camera modes, ground cutaway, structure,
state variables, rooms style, reset). The header comment of `graphview.js` documents the graph view.

The page reads three data sets (see "The data sets" below): the house, the building services and the weather. The services and the weather are optional: a 404 on
either leaves the page as a plain house viewer (with no services, or no weather).

## Boot order (`main.js`)

1. the renderer and scene (`scene.js`); the index (`fzk-viewer.json`), the services JSON, the weather JSON and the GLB are fetched in parallel;
2. the GLB is decoded, the house is added with one plain material and drawn: **first frame** (`app.timing.firstFrame`);
3. after that frame: textures, doors and windows, batches, the sun, the viewport (`viewport.js`), `ui.js`, then the shell
   (`shell-init.js`: dashboard, status bar, console, logs, graph tab, validate, actions, viewport controls, context menu and readings). The shell's modules
   are imported in parallel with the model and are not needed for the first frame; if they fail to load the house still works.
   `app.interactive` and the `interactive` event come after this (`app.timing.interactive`);
4. the services layer (`systems*.js`, only when the services JSON loaded), the WebMCP tools (`webmcp.js`, `webmcp-viewport.js`, `webmcp-features.js`), the scenery,
   then the weather (`weather.js` parses the JSON, `app.loadWeather()` imports `weather-fx.js`, `weather-ui.js`, `weather-rules.js`). `app.ready` and `ready`
   are the end of all of it (`app.timing.ready`).

The language is fixed at load (`i18n.js`: `?lang=`, then the saved choice, then the browser): the packs of `i18n/` are fetched before any module that uses `t()`
runs, and changing the language reloads the page.

Lazy (not imported until used): `walk.js` (`app.loadWalk()`), `fly.js` (`app.loadFly()`), `thermal*.js` (`app.loadThermal()`), `energy.js` and `energy-ui.js`
(`app.loadEnergy()`, first open of the Energy tab or the first energy tool), `scenery.js` (`app.loadScenery()`), `graphview.js` (first open of the Graph tab),
`zfight.js` (`app.findCoplanar()`), `measure.js`, `about.js`, `validate.js` (engine call), `display-panel.js` commands, `contextmenu.js` and `readings.js`
(started once the house is interactive, their cards and menus are built on first use) and the `i18n/` packs (only for es and de).
Without the services file the page makes no request for it and the shell says what needs the services layer. An idle page renders nothing (`app.frameCount`
does not move); the scenery animation, the weather particles, the flow animation and the graph's flow loop are the only things that ask for frames, and each stops
when its tab or the page is hidden.

## Modules

Shell (the dashboard; none of these draws in the 3D scene):

| Module | Owns |
| --- | --- |
| `dashboard.js` | rail, side panels, inspector, bottom tabs and their dock (bottom or right), sizes and resizers, top-right controls, theme, density, units, settings, zen; `app.shell` |
| `shell-init.js` | starts the shell after the house is on screen and wires the lazy panels |
| `menus.js` | menus (roles, keys, type-ahead), the command palette |
| `commands.js` | the command table (one table for menus, palette, About and keys) and the keyboard handler |
| `actions.js` | the commands, the content of the five menus, palette sources, reset with undo, the shareable link, exports; `app.commands`, `app.link`, `app.resetShell` |
| `display-panel.js` | the Display panel: every switch of what is drawn, "Redraw", "Defaults" with undo; `applySetting('key=value')` is its one entry point (menu, palette, WebMCP) |
| `statusbar.js` | the status bar, `app.notify(message, {ms})` |
| `logs.js` | the log (`app.log(level, source, message, data)`, `app.logs`) and the Logs tab; starts with the page |
| `console.js` | the SPARQL console (code blocks with line numbers) and the Results table; `app.console`, `app.results` |
| `validate.js` | the Validate tab: SHACL examples from the data, an editor, the engine's report; `app.validate` |
| `graph-tab.js` | the Graph tab: `graphview.js` mounted on first open, wired both ways to the selection, highlights, tints, flow on edges, options (box, grid or orthogonal edges, grouping by system or room, around the selection, minimise); `app.graphTab` |
| `inspector.js`, `pathview.js` | what is selected: element, room, device, run, structural element, surface; the vertical stepper of the supply path; Relations |
| `contextmenu.js` | the right-click menu (and a long press), its items per target, in orbit and in first person |
| `readings.js` | readings cards: gauges, plots and chips for a room, an opening or a device, or a thing a module registers (the weather); `app.readings` |
| `statevars-ui.js` | state variables in panels, generated from their definitions |
| `viewport-ui.js` | controls of the rendering API (structure colours, ground, section pop-over); they are disabled with a tooltip when the API is missing |
| `scenarios.js`, `scenario-view.js`, `scenario-editor.js`, `scenario-templates.js`, `state-graph.js` | scenarios: the model (documents, the pure impact, run, record, save, formats), the overview (cards, table, by room, by system), the editor, its templates and requirements, the state graph SHACL and SPARQL run on; `app.scenarios` |
| `systems-ui.js`, `thermal-ui.js`, `energy-ui.js`, `weather-ui.js` | services layers and scenarios, the thermal panel and tab, the Energy tab, the Weather panel and tab |
| `about.js`, `measure.js`, `clock.js` | the About dialog (the three data sets, their licences and the required attribution), the measure tool, the clock in the viewport corner |
| `tools.js`, `tool-models.js`, `tool-samples.js` | the hotbar and the handheld instruments of first person (keys 1 to 9, the wheel, left click uses, right button held zooms): the held 3D model with its readable screen, what each instrument reads from the page's own models (thermometer, air quality, laser distance, lux, multimeter, wall scanner, simulated Geiger counter, flashlight, a second page), the Measurements list; `app.tools` |
| `minimap.js` | the plan in the corner of the viewport (2D canvas): the walker or the camera, the room, a click to go there; `app.minimap` |
| `examples.js` | the catalogue of ready SPARQL examples as data (`catalogue(env)`, categories, notes; the nearest-things family, the checks, the materials and quantities); `queries.js` runs them and builds the merged store (the weather examples that join the house run on a store built in the browser from both files, `setStore('all')`); the Queries panel, the SPARQL tab and `list_examples` read the same list |
| `terminal.js` | the Terminal tab and the spotlight (a command line over the tools and the commands: `help`, `ls`, `select`, `sparql`, completion with hints, tables that continue with `more`, history); `app.terminal.register({name, summary, usage, run})` lets a module add commands (the materials ones come from `materials-boot.js`); `run_terminal_command` is its WebMCP tool |
| `tools.js`, `tool-models.js`, `tool-samples.js` | the hotbar of first person and the instruments (infrared thermometer, air quality, laser, multimeter, wall scanner, lux, a simulated Geiger counter, flashlight): each reads what the models say, measurements are logged and marked; flying is `walk.js` (`setFlying`); the weather station is a simulated instrument too |
| `materials-boot.js` | the part of the Materials section that is there from the start: `app.loadMaterials()`, `app.materialSwatch(id)`, the rail hook and the terminal commands `materials`, `material`, `buildup`, `quantities`, `purchase` |
| `materials-ui.js`, `swatches.js` | the Materials section (see below): the catalogue with drawn samples, the material detail, the build-up sections, the bill of quantities, the purchase list; `app.materialsUi`; loaded when the panel opens |
| `station.js` | the garden weather station (a virtual instrument: the weather source's values for the site, wind corrected to 2.5 m, driven through `app.statevars.provide` for the data's `ws-*` and `reading-available` variables); written by the 3D side's pass |
| `names.js` | the names the data owns in the page language, English included (`modelText`, `modelName`, the numbered families and the model's words; see "Names that come from the data") |
| `i18n.js`, `i18n/*.js` | the interface language: `t()`, `L()`, `dl()`, number and date formats, the packs (`materials.js` has the Materials section) |
| `shared.js`, `icons.js`, `classes.js` | helpers (`$`, `esc`, `ui` saved state, `fmt` units, `has(path)`, `rect3d`), inline SVG icons, names of classes, rooms and elements |
| `webmcp.js`, `webmcp-viewport.js`, `webmcp-features.js` | the WebMCP tools: `buildingTools()` (house), `shellTools()`, `systemsTools()`, `perfTools()`, `viewportTools(app)`, `featureTools()` (energy, weather, readings, graph, display, language, context) |

3D side:

| Module | Owns |
| --- | --- |
| `app.js` | the `app` object, event emitter, reset hooks |
| `scene.js` | renderer, camera and its glides, orbit controls, lights, sky, ground, quality, interior and outdoor lights, render loop |
| `viewport.js` | one canvas, panes (single, quad), orthographic panes, picking, camera modes; `section.js` cuts; `fly.js`, `walk.js` (X frees the mouse, click to use, Space jumps), `mouse-look.js` (their mouse look, see "Mouse look") |
| `sun.js` | NOAA solar position, site, sunrise/sunset, the sun path and the moon with its path, the sun paths of the year, compass rose, play day |
| `materials.js`, `batch.js` | canvas textures, PBR materials, colour modes, `paint()`; the batches (many elements as a few meshes) |
| `states.js` | doors and windows split into parts on hinges (swing, tilt, sliding), the state store |
| `roofwindow.js`, `roofwindow-geom.js`, `fixtures-roofwindow.js` | the roof window of the gallery (data `roofWindow`): a real hole cut in the triangles of the roof slab and the cut rafter clipped before the batches are made (`cutRoof()`), the frame, flashing, sash (top-hung since 2026-12-02: closed, vent, ajar/tilted 10 degrees, open 30, wide 45 swing the bottom edge OUT about the hinge at the top; `cleaning` turns it 160 degrees about the centre pivot, by hand only and with the blind up; the motor works up to `open`; 2026-11-30 data: every angle about the pivot), glass, handle bar, vent flap, reveal and roller blind as plain meshes (7 draw calls), the drive (a state command needs `rw-motor` live; the handle bar works by hand), the rain rule on weather, clock and state events; `app.roofWindow`; the trimmers and stubs are oriented boxes in `structure.js` |
| `roundwindow.js` | the two round gable windows (data 2026-12-03 `operation: centre-pivot-round`, `roundWindows`): their data as numbers, the fixed ring and the sash geometry that `states.js` `articulateRound()` hangs on a pivot group, `app.roundWindows` and the inspector rows (section "How doors and windows move") |
| `basement.js`, `terrain-hole.js`, `fixtures-basement.js`, `pool-drain.js`, `i18n/cellar.js`, `i18n/pooldrain.js` | the designed cellar of the 2026-12-07 data (section "The cellar"): walls, columns, beams, the outside stairwell, door, guard, the opening in the terrain, the room of storey -1; and the emptying of the pool (section "Emptying the pool"): the drain model, the valve key |
| `fixtures-kit.js`, `kit.js`, `i18n/kit.js` | the homemade CO2 monitor kit of the 2026-12-04 data (section "The CO2 kit"): the drawings of its nine node types from each node's `box`, the LED that the living room's CO2 asks for, the kit's card in the inspector, `app.kit`, the tool `get_kit` |
| `outline.js` | the highlight: a thin glowing yellow outline round what is selected (green, orange, cyan for the related rooms, elements and query results, faint white for hover); the surface keeps its own look. One post step after each pane (masks of the batch parts, edge shader), nothing when nothing is selected; `app.outline` (`set({mode:'outline'|'fill'})`, `info()`), Display > Highlight, `display.set highlight=outline|fill` |
| `railings.js`, `stair-walk.js`, `fixtures-extra.js` | the guards: the two gallery guards (IfcRailing) and the stair's balustrade are drawn from the IFC geometry into the IFC element's own proxy mesh before the batches are made (`states.js` calls `rebuildGuards()`): newels, a 4.5 cm handrail, a bottom rail (on each tread on the stair) and balusters with at most 10 cm clear, so the element keeps its guid, its pick, its outline and its x-ray/isolate/class/section/thermal look, with no draw call added; palette: dark steel for the gallery, timber for the stair. `mesh.userData.stair` (on the IfcStair mesh) holds the stair's centre, tread angles and heights; `stair-walk.js` takes the flight by hand (the default, see "The stairs" below) or, with the setting "Stairs: climb automatically", walks them as a scripted climb (walk.js `climb()`): 15 treads at 0.55 m/s along the slope, one eased step per tread with a small bob and pulse (none with reduced motion), the body turns with the flight, S turns back, going down is the same path from the head, walking into the foot or the head starts it; `app.walk.stairPlan(up)`, `app.walk.climbState()` |
| `rooms.js`, `ground.js`, `structure.js`, `statevars.js`, `reset.js` | room outlines, the trench, the structural rule (plinth cut at doors), state variables, reset scopes |
| `ui.js` | picking, selection, classes, storeys, layers, search, ready queries (`registerLayer`, `registerInfo`, `registerPickable`, `registerSearch`) |
| `queries.js` | ready SPARQL examples, the wasm engine, result conversion |
| `scenery.js`, `zfight.js` | sky dome, ground, tall trees, shadows, birds; the z-fighting diagnostic |
| `cloud-shadows.js` | passing cloud shadows: one seeded cumulus field at 1,200 m drifting with the weather's wind, its cover = the weather's cloud cover (the share of time the house is shaded); dims the sun light (`scene.js` `setCloudShade`, no shadow-map pass), shades the ground, plants and far landscape and draws the sky's clouds in the shaders; none at night, in clear sky or overcast; moves only while the scenery animates; `app.cloudShadows`, event `cloudshadow` |
| `fixtures.js`, `systems.js`, `thermal.js` | the parts of the services layer, its model (placement, live state, trace, scenarios, x-ray, isolate, in-wall runs, taps, flow), the thermal model (no DOM) |
| `energy.js` | the energy model (PV on the roof, inverter, battery, grid, loads, tariffs; no DOM): a day and a year, on the weather hours when a weather source is on |
| `weather.js`, `weather-fx.js`, `weather-rules.js` | the weather data and state (sources, what-if, eleven run-time state variables, SPARQL on the weather graph); its look in the 3D scene (light, clouds, rain, snow, fog, storm); the rules that read weather and house together |
| `main.js` | boot order, lazy loaders, `SYSTEMS_JSON` / `SYSTEMS_RETE` / `WEATHER_JSON` / `WEATHER_RETE` |

### Modules added after the first table

| Module | Owns |
| --- | --- |
| `land.js`, `land-view.js`, `land-trees.js`, `land-ui.js`, `landscape.js`, `landscape-data.js` | the land layer (below), its 3D look, the growth and foliage of the plants, the Land section of the Display panel; the far landscape behind the plot (a painted diorama, 3 to 6 draw calls) |
| `tree-detail.js` | branch skeletons inside the crowns of the land's trees and the leaves that fall (`check_building_trees.mjs`) |
| `outline.js` | the selection as a glowing outline round the silhouette instead of a fill (one post step in the page's own frame; `check_building_outline.mjs`) |
| `facade.js`, `facade-data.js`, `facade-kit.js`, `flag.js` | decoration of the outside (shutters, flower boxes, pots, the stone path with a branch of stepping stones to the pool, the terrace with table and parasol, number plate "12" (invented), rain barrel, sundial) and the flagpole: nothing of it is in the graph, the counts or a query, and it is not an element (shutters are pickables of kind `facade`). Shutters: two stacks on every rectangular window (all on the ground floor), at every quality level, as high as the opening, each closing over half of it; a stack is n leaves of one width that fold flat onto each other beside the window (one leaf, a bi-fold, an accordion of 3 or 4), n the smallest that opens against the wall on both sides and the same for all windows of a size (the nine 2 m windows: 4 leaves of 0.285 m, because of the narrow wall beside EG-Fenster-6); a fixture standing off the wall (the heat pump on its feet) lets a stack pass behind it; one exception: EG-Fenster-8 has its left stack only (the A/C's socket is on the wall 0.12 m from the right hinge: a data item); none on the front door, the terrace door or the round gable windows; `app.facade.layout().shutterFit` lists n, the leaf width and what was in the way. The decoration stays while something is selected; it hides in x-ray, isolate, by-class colours and the thermal view |
| `marquee.js` | the running line over the top bar: what the page is, then tips (`TIPS`, English keys, translations in `i18n/shell.js`), the sequence laid out as often as the width needs plus once, moved by one sequence in a CSS animation (no gap, no frame of the 3D view); hover or focus pauses it, reduced motion stops it |
| `pool.js`, `pool-view.js`, `pool-ui.js`, `fixtures-pool.js`, `swim.js` | the swimming pool: the SIMULATED model on the weather graph (water temperature, level, pH, redox, filter pressure, the cover, the heat pump, the dosing interlock), its 3D look (water shader, cover, lights), the Pool section of the Services panel and swimming in first person. A person's state change (a click, the context menu, a tool) wins over `auto` and is a setting; the log says so |
| `signals.js`, `signals-ui.js`, `phone.js` | SIMULATED mobile, Wi-Fi, FM, DAB+ and GPS signals through the walls, the roof and the trees, the coverage map (Display toggle and the phone), the terminal commands `signal`, `gps`, `wifi`, `radio`, the phone instrument on hotbar page 2 |
| `yearview.js`, `yearview-ui.js` | the year overview: 365 days x channels (energy, thermal, weather, pool) on the active weather source, a sheet over the 3D view (Simulate menu, `G Y`); its tools are `yearTools()` |
| `session-graph.js` | the SESSION GRAPH: what the page computes (sun, thermal day, energy, the weather used, live state, measurements) as RDF in the weather graph's vocabulary, built when asked; the Queries store `session`, `app.session` |
| `vision.js`, `vision-modes.js`, `vision-results.js`, `vision-sources.js`, `vision-extras.js`, `vision-ui.js`, `vision-boot.js`, `i18n/vision.js` | the vision modes: the house repainted by temperature, sound level, CO2, wind pressure or structural utilisation with a see-through shell, the storeys as layers and a HUD (section "Vision modes" below); `app.vision`, key `B`, tools `set_vision_mode`, `get_vision_mode` |
| `thermalcam.js`, `placed-tools.js` | the thermal camera (false colour of the page's own temperatures, labelled ESTIMATED) and instruments stuck on a surface that keep measuring there |
| `photos-boot.js`, `photos.js`, `annotate.js` | the camera button, keys and commands (small), then on first use the pictures (IndexedDB, nothing leaves the browser) and the drawing editor |
| `air.js`, `acoustics.js`, `i18n/air.js`, `i18n/acoustics.js` | CO2 in every room with wind and stack, and room acoustics (sections below), `app.air`, `app.acoustics`; both need the 2026-12-04 data and do nothing without it |
| `acoustics-ui.js`, `air-ui.js`, `i18n/topics.js` | the Acoustics and Gases sections of the Services panel (below), `app.acousticsUi`, `app.airUi`; commands `sim.acoustics`, `sim.gases` |
| `fixtures-gas.js`, `gas-live.js`, `rain-live.js`, `thing-actions.js` | the propane installation, the extract hood and the rainwater of the 2026-12-01/02 data (section "Gas, extract hood, rainwater" below): drawings of 28 node types, the simulation on the page clock, `app.gas`, `app.hood`, `app.rain`, `app.thermalExtra`, the verbs of the context menu and the inspector (`registerActions`) |
| `tv-live.js`, `things-live.js`, `fixtures-things.js`, `station.js` | the television picture and its signal (below), the stove, the isolator, the dish, the water meter dial, the weather station |
| `roofwindow.js`, `roofwindow-geom.js`, `fixtures-roofwindow.js` | the roof window (see the 3D table) |
| `stair-walk.js`, `railings.js`, `fixtures-extra.js` | the stairs: walked by hand (flights from a description, `app.walk.addStair`) or the scripted climb of the spiral stair, the guards built from the IFC geometry |
| `materials-boot.js`, `materials-ui.js`, `swatches.js` | the Materials section and tab (see below) |
| `step-walk.js` | the walking surface of first person (`surfaceZ(x, y)`: the terrain and the platforms the modules register in `app.walkSurfaces`: the house floor, the porch and its steps, the deck, the pool paving, the plant house) and the steps between them (an eased step with a small bob, a hop down, a wall above 45 cm); `app.walk.surfaceZ`, `app.walk.stepStats()`, event `step` |
| `session-inputs.js` | the external inputs of the session graph (parameters, weather drivers, states set from outside, the active scenario, datasets, model constants) as `ses:Input` nodes with `ses:value`, `ses:defaultValue`, `ses:changed`, linked to the runs that read them; `getters()` are the modules' own current values and defaults (compared as text, so 1 and "1" are the same; a what-if value where the data has one counts as changed). On a fresh page no input differs from its default: the example "Inputs changed from their defaults" returns no rows. A state a model sets by its own rule (the pool's cover, pump and heat pump on auto, the auto-fill valve, the weather station's reading flags) is not "set from outside": the modules say so in `app.modelStates` (`app.isModelState(id)`) |
| `weathervane.js` | a weathervane on the ridge (decoration, not in the graph, not pickable): the letters set to true north, the arrow into the weather's wind (it moves only while the scenery animates), shown while the roof element under it is shown; 5 draw calls; `app.weathervane` |
| `graphview-layout.js` | the layouts of the graph view (`graphview.js`): clusters, boxes, grid and orthogonal edges |
| `brick.js`, `brick-ui.js`, `i18n/brick.js` | Brick 1.5.0 next to the `sys:` terms (section "Brick" below): the card in the inspector, the Brick section of the Services panel, the colouring by class, `app.brick`, the tool `get_brick`; the nine ready queries of the category Brick are in `examples.js` |
| `webmcp-modules.js` | the WebMCP tools of photos (`take_photo`, `list_photos`, `annotate_photo`, `export_photo`), the session graph (`get_session_stats`, `query_session`, `get_session_inputs`, `explain_result`, `download_session`), the pool (`get_pool_state`, `set_pool`, `run_pool_day`, `pool_backwash`), the land (`get_land_at`, `list_trees`, `get_tree`, `set_land_years`, `get_phenology`), the placed instruments (`place_instrument`, `list_placed_instruments`, `remove_placed_instrument`), and by delegation `app.signals.webmcpTools()`, `app.reservoir.webmcpTools()`, `app.brick.webmcpTools()` (`get_brick`) and `yearTools()`; every one throws a message that says so when its layer is missing |

Everything the services have that touches the ground (the sewer connection's chamber and cover, the meter pit, the gully, the pull boxes) is built with `gzAt(node)` (`fixtures.js`: `app.groundZ` at its x, y), so the cover is flush with the DRAWN ground, with the land file and without it; a thing whose foot is at the data's terrain level stands on the drawn ground (`terrainDz` in `systems.js`), the dashed route markers of buried runs are draped on it (`dashGeometry`, 12 mm over). The sewer connection's chamber shaft goes from its cover down to the invert of the data (0.9 m below the ground at the plot's west side).

## The shell

`app.shell = { openSide(id), closeSide(), toggleSide(), openInspector(), closeInspector(), openTab(id), closeBottom(), toggleBottom(),
maximiseBottom(on), state(), onSide(id, fn), onTab(id, fn), setBadge(tab, text, hot), setTheme(t), setDensity(d), setUnits(u), openSettings(), notifyResize() }`.
Events: `panel` `{side | inspector}`, `tab` `{tab}`, `theme`, `units`, `shell`, `shellresize`, `command`. The state (which panel, sizes, theme) is kept in
`localStorage` under `reteBuilding.ui.v1`. Widths: at 900 px and under the inspector floats and the side panel gives way to it; at 640 px and under
the rail moves to the bottom, the menus fold into one "Menu" button and panels are sheets.

Everything the user can do is a command or a menu item, the same entry for the menu, the palette and the key, and every call that changes the
page is in the log. The shell uses an API of the rendering side only after `has('x.y')` says it is a function (`shared.js`): the control is
then disabled with a tooltip, never throwing.

### Add a side panel

1. In `building.html` add `<section class="pane" id="pane-NAME" data-pane="NAME" aria-label="..." hidden>` inside `#side` with a `.pane-head` and a `.pane-body`.
2. In `dashboard.js` add `['NAME', 'Title', 'icon']` to `RAIL` (the icon is a name in `icons.js`).
3. Fill it from a module started in `shell-init.js`; `onSide('NAME', fn)` runs when it opens (do lazy work there).

### Add a bottom tab

Add `<div class="tp" id="tp-NAME" role="tabpanel" data-tab="NAME"></div>` to `#btBody`, `['NAME', 'Title']` to `TABS` in `dashboard.js`,
build the content in a module and call `onTab('NAME', fn)`. `setBadge('NAME', text, hot)` puts a count on the tab.

### Add a command, a menu item

`defineCommands([{ id, title, group, keys?, enabled?, run }])` in `actions.js`; `enabled()` returns a reason string to disable the command, anything else
leaves it enabled. Menu items are `{label, run, keys?, check?|radio?, disabled?, keepOpen?}` in `viewMenu`, `layersMenu`, `simulateMenu`, `toolsMenu` or `aboutMenu`. `runCommand(id)` logs it and notifies when it is disabled.

### Add a WebMCP tool

Add `{ name, description, inputSchema, annotations?, execute }` to the array of the module that owns the thing (`buildingTools`, `shellTools`,
`systemsTools`, `perfTools`, `viewportTools`, `featureTools` in `webmcp-features.js` for energy, weather, readings, graph options, display, language and context actions). `webmcp.js` wraps every tool (timing, logging, the status bar pill, `window.reteBuildingTools`) and registers
it with `document.modelContext`; results are JSON of at most about 18 KB, errors are thrown with a message that says what to do. The checks derive
the expected list from those arrays, so a new tool needs no change in a test for its name, only one assertion that it works. A tool for a layer that is not there
(no weather file, no energy section) throws a message that says so; results are in English.

### Add a layer (a group of things drawn together)

`app.registerLayer({ id, label, color, group, count, visible })` adds a toggle row under Services; `group` is a three.js `Group` added to `app.house`.
`app.registerInfo(fn)` adds rows to the inspector of a picked thing, `app.registerPickable(object3D, id, meta)` makes it clickable, `app.registerSearch(fn)`
adds entries to search and the palette, `app.addExamples(title, items)` adds ready queries.

### Add a state variable control or a viewport API

A new API of the rendering side goes on `app` (feature-detect it with `has`) and its controls in `viewport-ui.js`; the shell never imports a rendering module by path.

### Add a translation

The interface is English, Spanish or German (`i18n.js`). The English text is the key: write `t('Open the console')`, never a translated string, and add the key to
a pack in `i18n/` with its `es` and `de` text (the same placeholders `{n}` in all three). The packs are one file per group of modules (`shell`, `panels`,
`view`, `scene`, `interact`, `energy`, `weather`, `minimap`, `features`); a later pack overrides an earlier one, so one concept keeps one word (the glossary: breaker is
es "interruptor automático", de "Leitungsschutzschalter"; RCD es "interruptor diferencial", de "FI-Schutzschalter"; socket es "toma de corriente", de "Steckdose").
Names the data owns (devices, rooms, scenarios, systems) come from `labels` and `i18n` tables of the data through `L()` and `dl()`; the 18 house elements that the
data's `i18n.houseElements` lacks are in `i18n/panels.js` for now. Ids, state values used in logic, SPARQL, IRIs and WebMCP tool names are never translated.
`check_building_i18n.mjs` fails on a literal passed to `t()` without both translations, on mismatched placeholders, and on any text of the page in es or de that is
still English (sentinels) after every panel, tab, menu and card has been opened.

Rules the audit enforces on top of that:

- One English text, one translation. The English text is the key, so the same key in two packs must carry the same text; the later pack wins at load, which used
  to hide a different word in the earlier one. A word with two meanings gets two English keys ("Grid layout" for the graph, "Grid" for the mains; "Clear sky"
  for the weather preset, "Clear" for the button; "Fill the pool", "Data channel", "Number of layers").
- One address per language: Spanish uses "tú" ("Haz clic", "Elige"), German uses "du" ("Klicke", "Wähle"). No "usted" and no "Sie".
- Text drawn into a canvas or a texture (instrument screens, the phone, the minimap, the pool display) goes through `t()` like any other text. Numbers shown to a person
  go through `fmtNum` (or `nf` of the module) and dates through `fmtDate` / `locale`, never `toFixed` or `toLocaleString()` without the locale: Spanish and German write a
  decimal comma.
- The language is fixed per page load (`setLang` reloads), so nothing already on screen has to be redrawn when it changes.

### The translation audit (`check_building_i18n_audit.mjs`)

`node tests/gate/checks/check_building_i18n_audit.mjs --static` needs no browser (the static check runs it too); without `--static` it also opens the page in en, es
and de, wide and at 390 px, and visits every surface: all rail panes with their folded sections, every bottom tab, every menu and submenu, the palette with a few
searches, settings, the four About sections, each tour step, an inspector for each kind of element and device, the context menus (door, wall, device, garden item,
terrain), the scenario editor, the terminal help, first person with every instrument and its screen text, the Simulate panels, the list of commands with their
disabled reasons, the notices the safe commands raise and the log. On a desktop window it also drives the analysis panes with a result in them (`_analysis_panes.mjs`:
Structure solved with its 3D legend, two Bridges sections solved, Wind finished at low resolution with its tables, one equation open, a material card with a changed value),
and `check_building_names.mjs` reads the same panes for names of the data in the wrong language. Every text, `title`, `aria-label`, `placeholder` and `<option>` that shows up is judged once, on the
surface where it first appears.

Static findings: S1 a `t()` literal without an es or de text; S3 a translation equal to its English source (the legitimately equal words are in `UNITS` and `COGNATES`,
per language, in the check); S4 one key with two different translations in two packs; S5 a user-facing literal (`.textContent`, `.title`, `setAttribute('aria-label')`,
`label:`, `hint:`, `>Text<` in a template ...) that no pack has as a key; S6 the same for `docs/building.html` without `data-i18n`. S2 (pack keys no source mentions)
is only listed: many keys are looked up from the data (a property id, a material), so it cannot fail. Browser findings: in es and de a text that equals an English
source, or is made of English words only, or has a number with a decimal point; in en a text with Spanish or German letters or that equals a translation. What the data
owns is not judged: the names of the model and every word of the data's own strings (`app.systems`, `app.land.data`), plus `tests/gate/.cache/tr-names-inventory.json`
when it exists. A text that is meant to stay as it is (a command name in the terminal help, a WebMCP tool name) is excluded in the check with its reason.

The findings are written to `tests/gate/.cache/tr-ui-findings.json` (counts per language and surface, the texts, the orphan keys) and every text seen to
`tr-ui-texts-<language>[-390].json`, both git-ignored. To add a string: write `t('English text')` in the module, add the key with `es` and `de` to the pack of that
module (`node` can append it; keep the placeholders), run the audit with `--static`, then the browser audit through `tests/gate/run-building.sh --only=i18n_audit`.

### Names that come from the data (`names.js`)

The house is a German IFC sample, so its rooms, storeys and elements have German model names ("Wohnen", "Innentuer-1", "EG-Fenster-4", "Wand-Ext-ERDG-1"), and a few
texts of the published data (frozen: never edited) embed them ("Antenna outlet TV/SAT/radio, Wohnen, south wall"). The page shows every such name in its language,
English included:

- The data's own names come first: `i18n.rooms`, `i18n.storeys`, `i18n.houseElements` and the others of `app.systems.i18n`, and the `labels` of a thing, through
  `dl()` and `L()` (`i18n.js`), `roomName`, `storeyName`, `elemName` (`classes.js`) and `nameOf`, `houseName`, `thingName` (`queries.js`). There is no
  English shortcut that shows the model's name any more.
- `names.js` covers what the data does not: `modelText(s)` is the last step of `L()` and `dl()`, so every name from the data passes it. A string that is a model name goes
  through the data's names, then through the numbered families of `FAMILIES` (`Innentuer-3` is "Interior door 3" / "Puerta interior 3" / "Innentür 3"); the model's room,
  storey and part words inside a longer text come from `WORDS` ("Wohnen" is "living room" / "salón" / "Wohnen"). Plain text without a model name is returned as it is.
- The model's own name stays reachable: the inspector has a line "Name in the model" (`data-model-name`), the search finds both the model's and the translated name
  (`nameForms`), WebMCP tools keep `label` / `name` and add `displayName`, raw SPARQL results stay raw data.

To add a name: a word of the model goes into `WORDS` with its three texts, a numbered family into `FAMILIES`; a name of the house itself needs nothing (the data's
tables have it). `check_building_names.mjs` builds its detector from the data (every German word of the model) and fails when one shows in English or Spanish on any
surface, or when a model spelling ("Innentuer", "Buero") shows in German.

### Add a reset hook

`app.registerReset(scope, fn, label, get)` (`app.js`): `scope` is `'view'`, `'states'`, `'time'` or `'simulation'`; `fn(changed)` puts the module's state back as on a
fresh load and returns `true` (the `label` is then listed in `changed`) or false; `get()` returns the state as plain data so that a test can compare a fresh page with a
reset one (`app.resetSnapshot()`). Put the label in a pack (`resetText()` translates it). Preferences are not state: language, theme, density, units, dock and panel
sizes, graph options and the minimap's on/off, collapse, heading and zoom stay as the user left them. `reset('all')` is the four scopes in the order simulation, states,
time, view. What registers today: sun paths (time), taps (states), flow animation, readings cards and the minimap's storey (view), the weather source, what-if and
look, the energy what-if and PV tint (simulation); `reset.js` itself resets the camera, layout, sections, ground, structure, x-ray, isolate, layers, floor loops,
colours, visibility, quality, doors, windows, devices, structure, pinned values, date and time, scenario, trace and thermal results.

**What "reset" means** (`check_building_reset.mjs` enforces it with a fingerprint of the page): *Reset view* is the initial view: it leaves first person and flight first, then orbit mode, the load camera, single layout, no section, no x-ray, isolate, soil, colour or heat-map mode, the layers as at load, no selection and no open inspector, the year overview closed, the root volumes off. The date and time stay (that is the simulation). *Reset everything* is a fresh load in every observable respect: the states of everything at the data's rest values (doors, windows, valves, lights, the TV, the roof window, the shutters), the pool's settings and its simulation, scenarios, what-ifs (energy, weather, signals), the date and time, the land years, the session graph forgotten, the walker's "first entry at the gate" memory. Kept on purpose: the language, theme, density, units, dock and panel sizes, the graph and minimap preferences, the pictures and the instruments stuck on walls (both are stored in the browser and a reload brings them back; the reset says "1 placed instruments kept"). Hooks added in the integration pass: the pool (`swimming pool`), the session graph, the shutters, the year overview; `app.on(event, fn, { first: true })` runs a handler before the others of that event (the pool uses it to see a person's state change before the services layer reacts to it).

### Add a weather variable

`VARIABLES` in `weather.js` are the eleven state variables of the site (temperature, humidity, wind speed and direction, global irradiance, cloud cover,
precipitation rate and type, snow depth, ground wetness, conditions). Since the 2026-11-30 services file the DATA defines them, with the same ids, on the thing `site`
(levels normalised: the open ends are the range's, not 100.001): `registerVariables()` then only attaches the live provider with `app.statevars.provide(id, fn)` (the value
comes from `app.weather.now()` as before). Only for older data, which lacks them, it registers its own definitions with `app.statevars.register` on the thing `weather-site`;
`SITE_THING` (a live binding) is whichever applies. The garden station's reading variables (`ws-*`) and `reading-available` are in the data too and are attached the same way:
`provide(variableId, thingId => value)`, `unprovide(variableId)`, `has(variableId)`, `siteThing()`; `setValue` on a variable with a provider throws and says where the value comes from.

### Add a readings provider

`app.readings.register({ id, type, name: () => string, series: () => [series] })` makes a thing that is not in the house graph readable: a series is
`{kind: 'gauge' | 'state' | 'chip' | 'load' | 'power', key, label, get}` (the shape `seriesOf()` builds; a gauge also has `vid`, `tid`, `v`). The weather registers
`weather`; `readings-ready` is emitted when `app.readings` exists, for a module that starts earlier.

## The 2026-12-03 data: conduits, pull boxes, standby

- **Conduits.** The 14 data and antenna cables inside the house lie in conduits (run props `conduit`, `conduitSize` M20/M25/M32, `laying: in-wall`, `concealed`, `signal` data or antenna, `insideEnvelope`) and two spare
  conduits are runs of kind `duct` with `props.spare`. They are hidden like the in-wall power runs and shown in x-ray, with isolate, in a section, selected, traced or in a result. A cable in a conduit gets a
  translucent tube round it (`systems.js`, mesh `userData.conduit`: the outer diameter of the size, slightly thicker than the cable; lime for data, magenta for television, apart from every system colour; the cable inside glows in the same tint so it reads in the walls); the stretch outside the walls' outline (the data's
  `layingMixM.outside`: the mast stretch of the satellite cable, the weather station's) is UV-resistant conduit, solid black; a spare is one empty dashed tube in pale grey (`dashedTubeGeometry` in `fixtures.js`). The
  inspector's path line says `conduit M20`, its rows have the new props, the labels come from the data in three languages.
- **Pull boxes** (19 nodes of type `conduit-pull-box`): a flush box with a lid (`fixtures-things.js`: a 47 mm back box, a flange, a 100 mm lid 8 mm proud, two screws and a stripe in the system's colour), drawn at the point
  of the data with its lid towards the room of `props.accessFrom` (`systems.js` `pullBoxDir()`), hidden with the in-wall runs and shown with them (or with the conduit that is shown). They hang off their run's source in the feeds
  (the television's off the multiswitch) and feed nothing: the television still gets its signal and `tv-coax-cut` still gives "No signal". `tv-live.js` reads `services.tv.linkBudget.recomputed.after` for the outlet levels.
- **Standby, unplugged.** `rule-supply.normallyClosed` and `props.normallyClosed` (the pool's waste port, tee, gully and their runs) rest closed on purpose: such a branch is STANDBY at rest (`t.standby`, not live, no
  mark, `svc.isStandby(id)`), the house sewer connection, which the stack also feeds, is live, and a failure is reported only when backwash, rinse or waste is asked for (`svc.wasteRequested()`) with the port closed, or when
  something outside the branch is cut too (then it is dead, as the data's scenario sets say). `scenarios.js` has the same rule in its pure model. A thing that has no supply because something upstream rests in its data
  state (the weather station's anemometer plug is `disconnected` until the user connects it, and the anemometer behind it) carries an amber pause mark (`t.rest`, `t.markerRest`) and the reason starts with "standby:"; the red cross
  is for what has failed. At rest nothing is marked red.

## Scenarios (the Scenarios tab)

A scenario says three things, each in the technology that fits it. **What changes**: steps that put things in a state (`select`: ids or a SPARQL SELECT whose rows are the things; `set`: the state)
or set a parameter (weather, date and time, energy). **What follows** is computed by the page, never written: supply along `brick:feeds`, support along `sys:bearsOn`, the thermal model;
`app.scenarios.impact(id)` / `impactOf(assign)` is the pure version (nothing in the page changes) and the cards, the hover and the editor use it. **What must still hold** is SHACL (core, Turtle)
run on the **state graph**: the house in that scenario as N-Triples built in the browser (`state-graph.js`, vocabulary in its header and in the editor), opened with `build_bytes` and queried with
`Graph.shacl` and `Graph.query` (about 40 ms for 4,000 triples). The graph files are read-only and the engine has **no SPARQL UPDATE** (`INSERT DATA` fails to parse), so a SELECT chooses the
targets and the page's state store changes them; a text shaped like `DELETE { ?x sys:state ?old } INSERT { ?x sys:state "off" } WHERE { … }` (or `INSERT DATA { s:cb-1 sys:state "off" }`) is accepted as a
FORMAT for a step: it is translated, not executed, and anything else is refused with a message.

Document: `{ id, labels {en,es,de}, description(s), category, icon, tags, steps: [{ select: {ids} | {sparql}, set: {state} } | { param: {weather} | {time} | {energy} }], expect: { shaclTurtle } }`.
The scenarios of the data are read-only documents made from the data's `off` lists; the person's are in `localStorage` (`reteBuilding.scenarios.v1`), exported as `.scenario.json` or `.ttl`
(a `sys:Scenario` with its steps, the shapes, and the document as a `sys:document` literal so that an import is lossless; the data has no scenario terms, these are an extension). Record turns the state
changes made in the page into steps. Only the scenarios of the data travel in the link (`sc=<id>`).

## Keys

`F` first person (the first entry is at the garden gate, facing the front door; later entries return to where you left), `WASD` and the mouse, `Shift` run, `Space` jump, double `Space` fly, `Ctrl` or `C` crouch, `X` frees the mouse and a click captures it again,
`E` or a click uses what is under the crosshair, `1` to `9` and `Tab` the hotbar (the mouse wheel too; on a trackpad a two-finger scroll looks around instead and a pinch zooms, see Mouse look), `T` sticks the instrument in the hand on a surface, `R`, `N`, `G`, `V` act on the instrument in the hand (phone: next app, network, GPS, radio),
`P` takes a picture, `Shift+P` takes one and opens it to draw on, hold `L` for the names on the horizon (room names are in View and Display), `G Y` the year overview, `G B` the Materials tab, `G M` the terminal, `Ctrl+K` or `/` the command palette, `B` the next vision mode (Thermal, Noise, Air; also in first person and flight), `Z` focus the viewport, `H` reset the view, `?` the full list (`commands.js` is the one table).

## Debug switches

`?lookdebug=1` logs each mouse sample the look filter drops, `?rawmouse=1` asks for raw pointer movement (`?rawmouse=0.5` scales it), `?quality=low|medium|high`, `?lang=es|de`, and **`?renderdebug=1`** (or `app.renderDebug.enable()`): every `requestRender` and every ticker keeps the call stack that made it and each frame drawn is logged with its causes (`app.renderDebug.frames()`, `.last()`, `.clear()`); off it costs one boolean test. An idle page (scenery animation off, nothing moving) draws nothing: the frames after a switch are the last frame of each animation that ended (the pool cover, the flow animation), found with this switch.

## What is real, designed, simulated or invented

| What | Kind | Where it comes from |
| --- | --- | --- |
| the house (walls, slabs, roof, doors, windows, stair, rooms) | real sample data | the IFC4 sample AC20-FZK-Haus of KIT (`fzk-haus.glb`, `fzk-viewer.json`, `fzk-haus-2016-12-21.rete`) |
| the services, the structure, the energy system, the pool, the gas, the hood, the rainwater, the materials and quantities | designed (synthetic, CC0) | `fzk-haus-systems-2026-12-09.*`; a plausible design, not a survey |
| the weather | real, public | PVGIS typical year and the 2025 ERA5 reanalysis through Open-Meteo, hourly (`fzk-haus-weather-2026-11-29.*`, CC BY 4.0, attribution in About) |
| the land (terrain, covers, soils, 8 trees and 26 shrubs, roots, growth, phenology) and the garden (the fence and its gate, rocks, 8 more shrubs, patches of tufts, the stone path, the terrace, the furniture, pots, lamps, the sundial, the flag, the weathervane, and what hangs on the house) | designed and typical (`synthetic: true`) | `fzk-haus-land-2026-12-07.*` |
| CO2 in every room with wind and stack through the open windows and doors (`air.js`), reverberation times and sound levels in the rooms (`acoustics.js`) | simulated by the page | simple zone and room-acoustics formulas on the data's openings, pressure coefficients, absorption and sound reduction (typical values, textbook formulas); estimates, not measurements and not a flow or sound simulation |
| the thermal day, the energy day and year, the bill, the pool's water, the kitchen air, the barrel, the TV link budget | simulated by the page | simple models on the data and the weather (formulas in each module's header); estimates, not measurements |
| mobile, Wi-Fi, FM, DAB+ and GPS signals, the coverage map, the phone | simulated, invented networks | `signals.js`: typical losses per material and band |
| the instruments' readings, the thermal camera | simulated | what the page's own models say at that point, labelled estimated or simulated |
| the façade decoration and the garden (shutters, flower boxes, pots, the stone path, the terrace, the parasol, the sundial, the number plate "12", the flag, the weathervane, the fence, rocks, tufts) | designed decoration, in the land graph | items of the `garden` section of the land data (a box, a host, links to the ground, the nearest tree, the pool and the buried runs); the number "12" is invented and labelled so, the flag is the page's own; the shutters change the thermal gain and the daylight (a simulated factor, 0.15 when closed) |
| the far landscape, the 130 far trees, the birds, the fireflies, the sky | backdrop (invented, page scenery on purpose) | not in any graph; one `backdrop` item of the land data says so |

## Draw calls

The default view (1400 x 860, quality high, the land on, the pool, the façade, everything the page opens with, scenery animating) draws **122** calls (`renderer.info.render.calls`, 2026-11-30, the 2026-12-02 data; 118 with the 2026-12-03 data: the conduits and their pull boxes are hidden in the default view); it was 114 before the fixtures' material groups got polygon offsets by depth (a detail must stay in front of its body far away: 8 more batches), and 125 to 127 before the weathervane's 16 meshes were merged into 5. The budget every check uses is the one constant `DRAW_CALL_BUDGET` in `tests/gate/checks/_fzk_data.mjs`: **134** (measured plus 10 %).

Per part (hide it, count again; the same view):

| Part | Calls | Notes |
| --- | --- | --- |
| services batches (`batch-svc`) | 43 | one opaque and one see-through mesh per material, side, shadow kind and polygon offset (a fixture's groups by depth: fixtures.js); levers, lamps and LEDs of the layers are dynamic and come on top (weather station 6, water 5, drainage 4, energy 2, pool 2, electrical 1, gas 1) |
| house batches (`batch-house`) | 23 | the IFC elements, the guards and the stair's balustrade are inside them (no call of their own); the bars and handles of the windows have their own offset (in front of the frame, which is in front of the sash) |
| scenery | 17 | sky, sun, moon, stars, clouds, ground, trees, bushes, rocks, tufts, flowers, fence, birds, the far landscape |
| façade decoration | 7 | one mesh per material (trim, timber, hard, plants, cloth, shutters, the stone path) |
| roof window | 6 | frame and flashing, the sash with its glass, the handle bar, the vent flap, the reveal, the blind: the moving parts cannot share a mesh with the fixed ones |
| weathervane | 5 | the fixed iron, the copper ball, the four letters, the turning iron, the rooster |
| flag | 3 | pole, cloth (animated in its shader), finial |
| land, pool view, sun path, moon path, the contact shadow | 1 each | |

The outside stairwell is part of the default view and is merged into two meshes (concrete, steel); the cellar interior is drawn only when it can be seen. Measured 2026-12-07: 122 calls in the default view (budget 134), 125 with the door open, 147 in x-ray, 133 in a section. A weather particle layer adds one call while it is drawn, the roots of the land four when asked, the outline post step two while something is selected.

## Timing (measured)

In the Playwright container (software WebGL through SwiftShader, 1400 x 860, quality high, the four data files), 2026-11-30: first frame 0.75 s, interactive 2.2 s,
ready 12.1 s (`app.timing`). An idle page draws no frame. Over three rounds of every panel and tab the heap stays at 167 MB and the page at 11,004 DOM nodes.
First person starts without a long task. The first opening of some parts costs one long task, once: the SPARQL console 2.0 s, the Energy tab 1.7 s (its year),
the Materials tab 4.8 s, the four views 0.9 s (later switches stay under 70 ms). These are what the checks see. On the GPU of the local suite (WSL2, D3D12
through Mesa) a new shader program is slow to build: the selections of the ready queries, the first time, built 11 programs in one 2.7 s frame.

## Tests

`tests/gate/checks/check_building*.mjs` holds 68 files (64 of them are the checks `building-checks.mjs` lists). CI runs one, `check_building_static` (no browser: modules, imports, es/de keys, the check files, the page's
files and data versions). `check_building_clearways` needs no browser either (it reads the services JSON; nor do `check_building_wind_solver` and `check_building_fea_bridges_model`). The 61 browser checks run locally before a PR: `bash tests/gate/run-building.sh` (on the GPU; `--swiftshader` without one) runs all of
them, the dashboard and `check_building_depth.mjs` included, and prints the table to paste in the PR; `tests/gate/building-checks.mjs` lists them with what each
covers and its time limit. `FZK_GL=gpu` (in `_fzk_data.mjs`: every check takes its browser flags from there) uses the GPU, unset SwiftShader; each run prints the
WebGL renderer it got. On the GPU the whole suite takes about half an hour (two at a time; the dashboard about 8 minutes); in SwiftShader about an hour (two at
a time; the dashboard about 20 minutes). Each check's whole output is kept in `tests/gate/.cache/building/<check>.log`. Two helpers are shared:
`_fzk_data.mjs` (routes the data, holds `DRAW_CALL_BUDGET`, the GL flags) and `_fzk_queries.mjs` (the ready queries, for `check_building_queries.mjs` in English
and `check_building_queries_lang.mjs` in Spanish and German).
Expectations that depend on the data (counts, labels, ids, sources) are read from the data at run time; weather variables are counted apart from the data's own.
Where a check bounds a time it compares the page with itself (a calibration query, the frames before a switch) rather than with a fixed number of milliseconds, so
the bounds hold on the GPU and in SwiftShader. One check alone (one container, 4 GB; for the GPU add the options of `run-building.sh` and `-e FZK_GL=gpu`):

```
docker run --rm --name fzk-check --memory 4g -v "$PWD:/work" -w /work/tests/gate mcr.microsoft.com/playwright:v1.49.0-jammy \
  bash -c 'node serve.mjs /work/docs 8112 >/dev/null 2>&1 & sleep 1; PGPORT=8112 node checks/check_building.mjs'
```

That reads the published data (`https://data.graphplaza.com/cad/`). To try data that is not published yet, mount its folders and set
`FZK_SYSTEMS_DIR`, `FZK_WEATHER_DIR` and `FZK_LAND_DIR` (for example `-v "<data>/systems:/systems:ro" -e FZK_SYSTEMS_DIR=/systems`).

## app object

Data (filled before `ready`):
`scene`, `camera`, `renderer`, `controls` (OrbitControls), `house` (Group holding the GLB and room floors/labels),
`graph` (fzk-viewer.json), `nodeByGuid` (guid -> node `{n,l,c,k,st,bd,adj,i,...}`),
`meshByGuid` (guid -> Object3D; a Mesh, or a Group for doors and windows, whose descendant meshes carry `userData.guid`),
`roomByGuid` (guid -> `{guid,label,storey,box:Box3,center:Vector3,floorZ,node}`),
`systems` (parsed systems JSON or `null`), `mode` (`'orbit'|'walk'`), `ready`, `HOUSE_CENTER`, `envTexture`,
`readyPromise` / `whenReady()`, `SYSTEMS_JSON`, `SYSTEMS_RETE`, `examples`, `boundedBy`,
`svc` (the services model, below, or `undefined`), `thermal`, `thermalUi`, `graphSource` (the `.rete` URL the engine really loaded).

Events: `on(event, fn)` returns an unsubscribe function; `off(event, fn)`; `emit(event, payload)`.
- `interactive` the house is drawn and usable; `ready` `{systems, services}` once everything is built (services, tools and scenery too)
- `select` `{id, kind: 'element'|'room'|'pickable'|null, node?, object?, label}`
- `state` `{id, state, prev, kind, label}`
- `mode` `{mode: 'orbit'|'walk'}`
- also: `time` (sun changed; payload is `sun.get()`), `site`, `sunpath`, `play`, `lights` `{on}`, `colourmode` `{mode}`, `quality`, `visibility`, `layer` `{id, visible}`, `result`, `walk`, `interact` `{id}` (walk mode use on a pickable), `render` (after each draw)
- added by the services pass: `svclive` (what is live changed), `xray` `{on}`, `isolate` `{system}`, `trace` (a trace result or `null`), `scenario` (a scenario result or `null`), `thermal` (a run's result), `thermalview` `{temps, sun}`, `resultclear`; `result` now carries `picks` (service ids found in the answer)

Rendering: `requestRender()`; `addBeforeRender(fn)`; `addTicker(fn, {fps})` can cap the rate (between calls it neither runs nor asks for a frame); `renderNow()`; `addTicker(fn)` where `fn(dt, now)` returns `false` to stop (any other
value keeps it and keeps drawing); `isAnimating()`; `frameCount`; `frameDt` (the step in seconds the tickers took in the last frame, at most 0.1: the checks
time what they sample by it).

Camera: `focus(object3D | Box3 | array, {snap, distance})`, `frameAll(snap)`, `animateCam(pos, target, ms)`.

Selection and panels:
- `select(guidOrIdOrNode | null, {focus})` selects an element or room by GUID (or unique label), or a registered pickable by id; returns `{id, kind, label}`; throws on an unknown id.
- `clearSelection()`, `selectedInfo()`.
- `registerLayer({id, label, color, group, count, visible}) -> {id, el, group, setCount(n), setVisible(b), isVisible(), remove()}` adds a toggle row under "Layers" in the left panel; the group is added to `house` if it has no parent; emits `layer`.
- `registerInfo(fn) -> unregister`. `fn(thing)` gets `{id, kind: 'element'|'room'|'pickable', node?, object?, meta?, label}` and returns an HTML string, a Node, an array of those, or null. Rows are added to the info panel of the selected thing.
- `registerPickable(object3D, id, meta?) -> unregister`. Makes the object (and its descendants) clickable; click calls `select(id)`. `meta.label`, `meta.kind` show in the info panel. Also usable with the crosshair in walk mode (E selects it and emits `interact`). **New:** `meta.hint` (a string, or a function returning one) is what walk mode shows under the crosshair instead of "Use".
- `registerSearch(fn) -> unregister` **(new)**. `fn(query)` (lower case, never empty) returns `[{label, tag, run}]`; the entries are appended to the search list.
- `addExamples(title, items)` **(new)** adds a titled group of ready queries after the page is built. An item is `{label, desc, q, pre?, cols?, run?}`: `pre` is extra `PREFIX` lines after the common ones; without `run` the query is run by the engine and its answer shown (and highlighted) like any other.
- `setVisibility({classes, storeys, roof, roomNames})`, `getVisibility()`, `showResult({label, cols, rows, idxs, picks?})`, `clearResult()`, `resultPicks`.
- `paint(object3D, {color, opacity, emissive} | null)` tints or restores an element (what selection uses). With the services layer, x-ray wraps it so walls, slabs and the roof stay translucent through selections and results.
- `restyle()`, `refreshInfo()`, `rebuildList()` **(new)**: repaint after selection/result state, redraw the info panel, redraw the search list.

States (`states.js`): `getState(id)`, `setState(id, state, {instant})` (throws on a bad value),
`states(id)` allowed values, `allStates()` `{id: state}`, `stateList()` `[{id,label,kind,state,values}]`,
`toggleState(id)`, `openness(id)` 0..1, `settleStates()` jumps to the end pose,
`registerStateful(id, {values, initial, kind, label, onChange})` for other things (light on/off, valve),
`openables()` the door/window articulations.
Doors: `closed|open`. Windows: `closed|tilted|open`. Persists nothing. The services layer registers every device that has a state in the JSON `states` map (kind = the node type).

Light and look:
- `sun.get()` `{date, time (local hours), timeStr, azimuth, elevation, direction (Vector3, model frame), isDay, sunrise, sunset, solarNoon, ...Str, site}`
- `sun.set({date:'YYYY-MM-DD', time: hours | 'HH:MM'})` local to the site; `sun.position(dateTime, siteOverride?)` is pure (dateTime: Date, ms, ISO string with offset, or `{date, time}`) and returns `{azimuth, elevation, direction, isDay, declination}`; `sun.sunTimes(date)`; `sun.playDay(bool)`; `sun.setPathVisible(bool)`; `sun.site` (a copy of the current site).
- `setSite({latitude, longitude, timezone, trueNorth:[nx,ny] | northAzimuthDeg})`. Defaults: 49.10, 8.43, Europe/Berlin, north = +Y. Taken from `systems.site` when present (the IFC says the house is turned 50 degrees). Also `app.sun.setSite`.
- `getSunDirection()`, `applySun(dir, elevationDeg)` (low-level; `sun.set` calls it).
- `setInteriorLights(on)`, `getInteriorLights()`, `setRoomLights(rooms)`, `interiorLightGroup`. Without the services layer: one point light per room near the ceiling; they follow the sun automatically (on below 4 degrees) until `setInteriorLights` is called by hand. **With it:** `interiorLightGroup` is hidden and `setInteriorLights(on)` switches every indoor light fixture (and the switches that control them) on or off; `getInteriorLights()` is true when any indoor light is on. The sun still turns them on at night and off by day (only when it crosses 4 degrees, so a light you switched stays as it is), and the outdoor lights follow the same rule.
- `setColourMode('realistic'|'class')`, `getColourMode()`; `setQuality('high'|'low')`, `getQuality()` (low = no shadows; default low under 860 px).

Tools (`app.tools`, started with first person): `list()`, `select(idOrIndex)`, `selected()`, `use(o?)`, `zoom(bool)`, `measurements()`, `clearMarkers()`, `register(def)`, `setRadiationModel(fn)`, `setEnabled(bool)`, `sample(id, o?)`; event `tool`. Space twice flies in first person (`walk.setFlying(bool)`, `walk.isFlying()`).

Walk: `walk.enter({x,y,storey,yaw,lock})`, `walk.leave()`, `walk.toggle()`, `walk.info()`, `walk.teleport(x,y,{storey,yaw})`,
`walk.step(dx,dy)` (collision move), `walk.blocked(x,y,storey)`, `walk.interact()`, `walk.climb()`, `walk.roomAt()`, `walk.findFree(x,y,storey)`, `walk.active`.
Fixtures do not block the walker.

### Added by the later passes

Reset: `registerReset(scope, fn, label, get)`, `resetHooks`, `resetSnapshot()`, `reset(scope)`, `resetText(x)` (see "Add a reset hook").

Language: `app.i18n = { lang, locale, LANGS, t, L, dl, has, missing, setLang, applyStatic, modelText }`; `searchVariants(q)` and `gloss(s)` in `i18n.js` (search synonyms such as
"enchufe" for a socket, and the glossary words that override the data's own).

Sun and moon: `sun.setPathVisible(b)`, `sun.pathVisible()`, `sun.setYearVisible(b)`, `sun.yearVisible()` (the arcs of the sun over the year), `app.moon = { get(), position(), times(),
setPathVisible(b), isPathVisible(), labels() }`. Both the sun path and the moon path are on at load. Camera: `animateCam(pos, target, ms)` and `glideCamera(to, ms)` (soft glides),
`setLightsAuto(b)`, `resetLights()`, events `lightsauto` `{auto}`, `sunyear`, `sunpath`, `moonpath`.

Services: `svc.setFlowAnimation(b)`, `isFlowAnimation()`, `flowState()`, `setTap(id, open?)`, `tapList()`, `setFloorLoops(b)`, `floorLoopsVisible()`; events `flow`, `floorloops`. Runs inside the
house (laying `in-building`, or none recorded) are shown only in x-ray, with isolate, in a section cut and for what is selected, traced, in a result or a scenario; the PV modules follow
the roof element they sit on (Roof toggle, storey filter).

Weather (`app.weather`, `weather.js`): `source()`, `setSource('tmy' | 'y2025' | 'off')`, `active()`, `scenario()`, `setScenario(preset | {dT, cloud, rain, wind, windDir, rh, tCap, thunder})`, `resetScenario()`,
`simulated()`, `now()` (the hour of the sun clock: T, RH, wind, windDir, GHI, DNI, DHI, cloud, precip, precipType, conditions), `ground()` (snow depth, wetness), `at(date, hour)`, `day(date, {stepMinutes})`,
`irradianceDay(date, {stepMinutes})` (steps `{h, ghi, dni, dhi, T, RH, wind, ...}`; irradiance is the mean over the step, `h` the local hour of its start), `yearIterator({stepMinutes, year})`,
`daily(date)`, `monthly()`, `findDay(kind)`, `jumpTo(kind)`, `sources()`, `attribution(id)`, `fx()` and `setFx({light, clouds, rain, wind})` (the 3D look; the Weather panel has one switch for all four),
`describeScenario()`, `sparql(q)`. Event `weather` `{what: 'source' | 'scenario' | 'fx', ...}`. `app.weatherFx` draws it, `app.weatherRules` evaluates the rain, snow and storm rules, `app.weatherUi` the panel.
The thermal model and the energy model use the source when it is active and their own typical climate when it is off.

Energy (`app.energy`, `energy.js`; `await app.loadEnergy()`): `runDay(date?, over?)`, `runYear(over?)` (every day of the weather source when one is on, else one typical day a month; the result has `weather`,
`daysRun`, `ms`), `current()`, `get()`, `params()`, `setParams(p)`, `reset()`, `defaults()`, `csvDay(r)`, `csvYear(r)`, `setModuleTint(on)`, `model()`; event `energy`.

Readings (`app.readings`): `register(provider)`, `values(id)`, `has(id)`, `list()`, `open(id, {x, y}?)`, `close(id?)`, `isOpen(id?)`, `resolve(target)`, `mini(id)`, `history(key)`, `series(id)`, `name(id)`; events `readings`, `readings-ready`.

Minimap (`app.minimap`): `show(b)`, `visible()`, `enabled()`, `collapse(b)`, `setHeadingUp(b)`, `setStorey(n)`, `setZoom('house' | 'plot')`, `info()`, `toPoint(x, y)`; event `minimap`.

Context menu (`app.contextMenu`): `open(target, x, y)`, `close()`, `isOpen()`, `itemsFor(target)`, `target`; event `contextmenu` `{open}`. Graph tab (`app.graphTab`): `setOptions(o)`, `getOptions()`,
`focusOn(id, hops)`, `focus(iri, grouping)`, `state()`, `refresh()`; event `graphoptions`. Display: `applySetting('key=value')` of `display-panel.js`; events `backdrop`, `roomstyle`.

Other events: `state`, `select`, `mode`, `time`, `site`, `layer`, `visibility`, `xray`, `isolate`, `section`, `scenario`, `trace`, `svclive`, `thermal`, `reset`, `simulationreset`, `agent` (a WebMCP call finished), `theme`, `units`,
`panel`, `tab`, `shellresize`.

## The data sets and how the checks route them

| Set | Addresses | Notes |
| --- | --- | --- |
| the house | `https://data.graphplaza.com/cad/fzk-haus.glb`, `fzk-viewer.json`, `fzk-haus-2016-12-21.rete` | IFC4 sample of KIT (AC20-FZK-Haus); on R2 |
| the building services | `.../cad/fzk-haus-systems-2026-12-09.json` and `.rete` | a designed, synthetic layer (CC0 1.0); contract: `CONTRACT.md` of the data (`rete/data/cad/systems`) |
| the weather | `.../cad/fzk-haus-weather-2026-11-29.json` and `.rete` | PVGIS typical year and the 2025 reanalysis, hourly, CC BY 4.0, attribution required (`sources[].attribution`); contract: `CONTRACT.md` in `rete/data/cad/weather` |
| the land | `.../cad/fzk-haus-land-2026-12-07.json` and `.rete` | designed and typical (`synthetic: true`): terrain, covers, soils, 8 trees and 26 shrubs with root space, growth, phenology, and the `garden` section (local until it is uploaded; the 2026-11-30 file is published and has no garden); contract: `CONTRACT.md` in `rete/data/cad/land`; optional: without it the ground is flat and the plants procedural |

`tests/gate/checks/_fzk_data.mjs` is the one place the checks route the three sets that may not be uploaded yet: `routeFzkData(page | context, {systems, weather, land})`.
With `FZK_SYSTEMS_DIR` set the two services addresses are answered from that folder, with `FZK_WEATHER_DIR` the two weather addresses, with `FZK_LAND_DIR` the two land addresses; a variable that is not set
leaves the live address alone, so the same check works after the upload. `{systems: false}` or `{weather: false}` answers with a 404: the page is then the plain house
viewer (`check_building.mjs` does that with both, in one context, and asserts the page is ready without errors). A check that compares the page with the data reads the
same file the page gets (`readSystemsJson`, `readWeatherJson`, `readLandJson`): the folder when it is set, else the published address. Without the folders (as in CI) every
check runs; `check_building_land.mjs` then leaves out two comparisons that need the land folder's `reference/terrain-h.js` and `raw/page-layout.json`, which are not
published, and lists them in its `notes.notRun`.

## Since the last rewrite (short)

- **Energy, PV wiring** (`energy.js`): the parameters `wiring` (designed or other layouts), `stringing`, `treesShade`, `treeHeightM`, `mpptGlobal`, `mpptWindow`, `mpptCurrentLimit`, the optimiser and micro-inverter
  efficiencies are what-ifs of the model; the Array block of the Energy tab draws the modules, strings and curves. The DC isolator is a node of the string path in the 2026-11-30 data.
- **Readings in the inspector** (`readings.js`): a card under the header of a room, an opening or a device (gauges, band bars, a sparkline); `app.readings.register` adds things that are not in the house graph.
- **The graph tab** (`graph-tab.js`, `graphview.js`): sources (house and services, weather), groupings (class, namespace, system, storey, room, circuit), context menus shared with the 3D view, options saved in the link (`go=`),
  thumbnails (`app.thumbnail`, `app.materialSwatch`).
- **Scenarios** (`scenarios.js`, `scenario-view.js`, `scenario-editor.js`, `state-graph.js`): a card per scenario with the data's count, preview without changing state, SPARQL-selected steps, record, a state graph and SHACL
  expectations; a scenario cuts a thing by the state the supply rule blocks on (`cutState`: off, closed, disconnected, misaligned ...).
- **Flight and instruments** (`walk.js`, `tools.js`): see the table above; `set_flying`, `list_instruments`, `select_instrument`, `take_measurement`, `get_measurements` are the tools.
- **The data version**: the page asks for `fzk-haus-systems-2026-12-09.*` (and `.quantities.json`), `fzk-haus-weather-2026-11-29.*` and `fzk-haus-land-2026-12-07.*`; the weather file is published, the 2026-12-09 services file (the 2026-12-08 data, the cellar under the whole house, the outside stairwell, the house water reservoir and the pool drain to the sewer, with the pipes, ducts and cables laid clear of every walkway, plus Brick 1.5.0) and the 2026-12-07 land file (the garden rerouted round the cellar stairwell) are local until they are uploaded (the land file of 2026-11-30 is published; the page falls back to its own layout when the land file has no `garden` section); `FZK_SYSTEMS_DIR`, `FZK_WEATHER_DIR` and `FZK_LAND_DIR` route them to a local folder to try a version that is not.

## Materials (`materials-ui.js`, `swatches.js`, `materials-boot.js`)

The services file of 2026-11-30 has a `materials` section (CONTRACT.md, "Materials and quantities"): a catalogue of materials in categories, each with properties (value, unit, source class
`standardTypical`, `assumption` or `fromIfc`, a range where given) and a `swatch` (colour, roughness, metalness, a pattern keyword with parameters); build-ups with ordered layers and
computed and declared U-values; quantity lines per element and material; a purchase list; `byElement` (the elements by IFC GUID, node id or run id, with their build-ups and
materials). The quantity lines are in a second file, `fzk-haus-systems-2026-12-09.quantities.json` (`app.SYSTEMS_QUANTITIES`), fetched when the sheet's Quantities view first opens.
Everything is also in the `.rete` (`sys:Material`, `sys:BuildUp`, `sys:Layer`, `sys:QuantityLine`, `sys:PurchaseItem`); the page's material examples run on it.

- Where it lives: a rail entry **Materials** (side panel: the catalogue with samples, search, category chips, sort, "only what the IFC names"; a click opens one material) and a bottom tab **Materials** right after Scenarios (`#tp-materials`, command `tab.materials`, key G B). The tab has four sub-views: **All materials** (every material in one sortable table or as cards: sample, name, category, where used, density, conductivity, specific heat, vapour resistance, fire class, net quantity, mass, purchase lines; column chooser, text filter, category chips, numeric ranges, a totals row, Show in 3D per row and for the listed set, CSV of the visible rows; above it a row of preset questions and the SPARQL of the current filters, collapsible, with Open in SPARQL: the rows of a preset equal that query's result), **Build-ups**, **Quantities** and **Purchase list**. `app.materialsUi.openSheet(view, id)` opens the tab at a sub-view; `tableState()` and `setTable()` read and set the table.
- Lazy: nothing of it is fetched at boot. `app.loadMaterials()` imports the two modules (the panel opening, an element with a material selected, a command, a tool or the shareable
  link `mat=<id>` does it). `app.materialSwatch(id)` (the graph view's thumbnails) answers null the first time and loads the module; `app.materialsUi.sectionFor(id)` is the inspector's
  "Material" section (the build-up of a wall, slab, roof, door or window drawn to scale, its materials as links).
- Samples: `swatches.js` draws each pattern on a 2D canvas (concrete, plaster, block with joints, timber grain, planks, tiles, roof tiles, metal finishes, glass, gravel, soil, membrane, XPS, EPS beads, wool, OSB, PV cells),
  deterministic per material id, crisp at 2x, cached. They echo the 3D textures of `materials.js` without importing it.
- Build-up sections: SVG, layers to scale (a hairline layer keeps 1.5 px), the temperature line for the exterior wall and the roof only, from the layers' conductivities and R_si + R_se = 0.17 m2K/W (inside from the
  selected room's set point or 20 C, outside from `app.weather.now()` or the design temperature, both editable). A construction whose layer sum does not reproduce the data's U-value within 3 % (windows, doors,
  floors on soil) gets no line, and says so. The dew point is not computed.
- Purchase list: `order = ceil(net x (1 + waste/100) / pack) x pack`, which reproduces the data's `order` on every line; the waste factor and the rounding toggle are what-ifs of the page (never written to the graph),
  ticks are kept in `localStorage` (`reteBuilding.materials.ticks.v1`), CSV export of the purchase list and of the bill of quantities (Tools menu, commands `export.purchase`, `export.quantities`).
- Also: examples category "Materials and quantities"; terminal `materials`, `material`, `buildup`, `quantities`, `purchase`; WebMCP tools `list_materials`, `get_material`, `list_buildups`, `get_buildup`,
  `get_quantities`, `get_purchase_list`; the SHACL examples of the data (`element-has-material`, `material-density-category`, `buildup-layers-sum-thickness`, `purchase-line-valid`) appear in Validate because they come from the data.
- Limits: typical textbook values and designed build-ups, not product data; quantities are computed from the model's geometry with stated yields and waste; no prices, no embodied carbon.

## The television (`tv-live.js`, `i18n/extras.js`)

When `tv-set` is `on` and the supply logic powers it, its screen shows a 320 x 180 canvas: 1 Rete Aerial (a fly-around of twelve 256 x 144 pictures of the house, made in the background one small render at a time while the page is idle and the view stands still (in the first 20 s after the switch-on not while the page animates: a picture competes with the page's frames for the GPU), kept for the session and refreshed slot by slot when the look of the day changes; the programs a picture needs that the main view has not built are compiled first, a few per slice, only for what is visible),
2 Rete Weather (the weather graph), 3 Rete Test, 4 House monitor (HDMI: solar, battery, room temperatures, simulated). The picture needs the aerial outlet to be live in the supply
logic (dish aligned, multiswitch powered...); satellite channels fade with rain by the data's link budget (`services.tv.linkBudget`: nominal margin 10.4 dB, 0.0188 R^1.217 dB/km x 5.35 km x 0.65, a wet dish 2 dB, snow 3 dB; the older assumed 7 dB and 0.0239 R^1.18 over 6 km only when the data has none): clean, blocks and freezes, "No signal" below 0 dB or when the coax box is cut (`tv-coax-box`, scenario `tv-coax-cut`).
Context menu and inspector: Next / Previous channel, Signal info. Ticks at 10 fps only while on, powered, in view within 14 m and the page animates. `app.tv`.

## Gas, extract hood, rainwater (`fixtures-gas.js`, `gas-live.js`, `rain-live.js`, `i18n/gas.js`)

SIMULATED, on the page clock (the sun's date and time; never a timer). Gas: two cylinders in a cabinet with a louvred door (click or "Open the cabinet door"), the yellow pipe with clips, entry valve, solenoid, thermal
shut-off, socket, safety hose and the four-burner hob with knobs and flames (blue cones, a flicker only while the page animates, a faint warm ring at night, no light objects). A burner lights when the gas path is live
(the data's `rule-supply`, with `rule-gas-changeover`: the regulator is live when EITHER cylinder is not empty, `svc.anyOf`) and the spark has power or it is lit by hand; propane use = sum(kW x fraction) / 12.88 kWh/kg
from the service cylinder; below 0.5 kg the regulator changes over (one log line); both empty: flame failure; a leak (`app.gas.leak()`) reaches 10 % LEL: detector alarm, solenoid closed (latching), burners out.
Hood: stages off to boost, the interlock (the make-up air flap opens first; a flap that is stuck or without power holds the hood off; run-on 60 s), a stuck damper (fan runs, no flow). Kitchen air: a well-mixed box with
the formulas in the header of `gas-live.js` (CO2 and humidity as `room-co2` / `room-relative-humidity` of the kitchen, hood capture by stage, open windows, the extract point's flow); heat gain and the hood's ventilation loss
enter `thermal.js` through `app.thermalExtra`. Rainwater: gutters, downpipes, gullies, diverter and barrel are the data's nodes (the facade no longer draws them: `app.facade.gutters().drawnByFacade`), the barrel fills
by 35.75 l per mm while the diverter is `to-barrel` (rule at 240 l), the water in the runs flows only while it rains. The Energy tab has a propane line; its cost appears only when a price is typed (what-if, no default).
The rain garden (cover kind 3 of the land layer) is drawn soaked while it rains and dries with the weather's ground wetness, half again as slowly (`rain-live.js` syncWet, `app.land.setRainGardenWet`).
Data 2026-12-04 has a simpler rainwater design: no gullies and no buried pipes. Each downpipe ends 0.15 m above the ground in an open shoe over a splash block (node type `rain-splash-block`, `rain-splash-sw/se/nw/ne`, about 0.30 x 0.60 x 0.06 m) that lies on a gravel strip along the plinth, which the facade draws and which falls 2 % away from the house. The water leaves there, next to the foundation, which is not ideal; the gravel and the fall are what keep it off the plinth. The north-east block gets water only while the diverter is `to-drain` (shown as "to the ground") or the full barrel overflows. Nothing is piped to the rain garden any more: `app.rain.garden()` stays at 0 l and the hollow only takes surface water. While it rains a thin stream falls from each shoe and a sheet of water grows on the block and the gravel in front with the rain rate; it fades over about 45 minutes of page clock after the rain stops (`app.rain.splash(id)` = `{wet, flow, litres, litresToday}`). It moves with the clock events, not with frames, so a still level shows it without any loop. With older data (2026-12-01 to 2026-12-03) the gullies, soakaways, chamber and pit are drawn and counted as before.

## The CO2 kit (`fixtures-kit.js`, `kit.js`, `i18n/kit.js`)

The services data of 2026-12-04 has a system `kit`: a homemade CO2 monitor on a small side table next to the wood stove in the living room. It is a designed example, not a survey, and it is not part of the controls of the house: no `controls` link and no rule names it. The only link into the house is the supply, a socket that feeds its USB power supply, so every scenario that cuts that socket reaches it (RCD 1 trips 146 things, six of them are the kit's).

- **What it is.** 42 nodes (the table, the whole kit, a breadboard, an Arduino Uno-class board, an NDIR sensor module of the MH-Z19 kind, three 5 mm LEDs with a 220 ohm resistor each, the USB power supply and 30 pins) and 12 runs (11 jumper wires with `colourHex` and a 3D path, one USB cable). The top-level `kit` has the thresholds, the breadboard grid, the wiring and the firmware source text (CC0).
- **How it is drawn.** Every node is drawn from its own `box` (the data says so: `size` stays `[w, d, h]`), so `place()` in `systems.js` puts a node of this system at the centre of its box with no rotation and `fixtures-kit.js` draws in world coordinates minus that centre. The table, the board and the sensor are met within a millimetre. The breadboard has its holes as merged boxes, not a texture. A pin is one gold post, 1.2 mm across, a part of its own, so each of the 30 stays pickable; the click box of a part is its own box (a plate gets 12 cm). The wires are tubes of 1.1 mm radius in their own colour (the USB cable 2.5 mm); the click box of a wire is 3 mm.
- **Draw calls.** Everything goes through the services batch, the materials have no texture and no environment map. The kit adds 2 draw calls (measured 2026-12-04: 93 with it, 91 without, every layer on) (`check_building_kit.mjs` hides its layer and counts); the budget is unchanged.
- **The LEDs.** `kit.js` lights the LED that the data's thresholds name for the `room-co2` of the living room (green below 800 ppm, amber 800 to 1200 both included, red above 1200), only while the LED has power (`app.svc.thingFor(id).live`). It runs when `room-co2` changes (events `value` and `values`) or the supply changes (`svclive`), never per frame. The thresholds differ from the bands of the variable (800 and 1400) on purpose: the kit is its own design. With RCD 1 tripped the kit is dark; `reset_states` brings it back. `air.js` writes `room-co2` for every room.
- **The inspector.** Selecting the kit or its board shows what it is, that it is a designed, homemade example and not part of the controls of the house, the thresholds, the wiring as a table (wire colour, from pin, to pin), the 30 pins as buttons, and the firmware in a scrollable monospace block with a copy button. The line that says which LED is lit follows the value while the card is open.
- **Tools and queries.** `get_kit` (read only) returns the parts, pins, wires, thresholds, firmware, the CO2 now, whether the kit has power and the LED that is lit. The category "The CO2 monitor kit" has the four ready queries 82 to 85 of the data (which pin drives the red LED, what is wired to the sensor, the firmware, everything that feeds the board back to the street).
- **Typical sizes.** In the 2026-12-04 data every node has a `box` and a `size`; the 269 nodes that had none carry a typical size (`sizeSource: 'typical'`). `initSystems` keeps that size apart as `typicalSize` and leaves `size` as the design gave it, so a plate still goes on its wall and a device still has the dimensions of its drawing. Only the kit is drawn from `box`.
- **Test.** `check_building_kit.mjs`.

## The cellar (`basement.js`, `terrain-hole.js`, `fixtures-basement.js`, `i18n/cellar.js`)

The services data of 2026-12-07 has a `basement` section. It is designed: the KIT house model has no cellar. The page draws everything from the data.

- **The room.** One room of storey -1 under the whole footprint of the house: 107.16 m2, 2.34 m clear, 250.75 m3. RC walls under the exterior walls, a floor slab, a ceiling slab, seven columns and five downstand beams under the load-bearing internal walls (1.99 m clear under a beam). `basement.elements` has 31 boxes, drawn from the data. The older strip foundations, the pad of the spiral stair and the gravel and blinding layers are superseded by the cellar (`props.supersededBy`) and not drawn. Heat, air, acoustics and the structural design are not modelled; the card and `basement.notModelled` say so.
- **The way in.** From outside: an open RC stairwell against the east facade, south end, with 15 risers of 0.183 m (14 treads, going 0.25 m), a landing, two retaining walls, a permanent guard with three rails (opening at the head), two handrails and a stair light. The foot of the stair has a gully that drains to the sump. The door is steel, 0.90 x 2.05 m, in the east wall; E or a click opens it. The lining (4 boxes) stays in the wall, only the leaf turns about the data's hinge. There is no hatch and no hole in the living room floor.
- **What is always drawn.** The stair, retaining walls, kerbs, guard, handrails, door lining, foot drain and the east wall and ceiling slab that close the stairwell. No state changes any of them; only the door leaf moves. (`check_building_basement.mjs` compares their meshes and boxes before and after the door opens.)
- **When the interior is drawn.** Only when it can be seen: the door open or swinging, x-ray, a section cut, a result or the selection naming the room or the door, the walker below ground, or a camera below ground inside the cellar or the stairwell. `app.basement.why()` names the reason. Closed and seen from above it costs no draw call.
- **The terrain is open over the stairwell.** Page side only: `terrain-hole.js` cuts `basement.exteriorStair.terrainOpening.rect` out of the ground plane, the contact shadow and the scenery ground with one shader discard, and out of the model's lawn plate by triangle before the batches. Nothing of the garden is hidden: the land data 2026-12-07 routes the stepping stones, tufts and flowers round the stairwell, and `facade.js` lays the gravel bed round it when the land data has `garden.reroute`. Ray and pixel tests in `check_building_basement.mjs` look down the stairwell and through the open door at low, medium and high quality.
- **The rooms and the door in results.** `app.basement.rooms()`: the one room, with area, clear height and volume; it is in the search list, has a card in the inspector, is storey -1 of the minimap (full 12 x 10 footprint, columns and beams shown) and is `bot:Space` in the combined graph, so every rooms query returns 8 rows. A result row that names the room or the door is a pick: `app.basement.has(id)`, `isRoom(id)`, `objectFor(id)`; the floor takes the result colour and a click in Results selects and frames it. The per-room SHACL examples still report the same three violations as on 2026-12-04, none in the cellar.
- **First person.** The flight is registered with `app.walk.addStair()` all the time (it is outside). The walker goes down with W, E opens the door, the cellar is the walker's storey -1 (`app.walkLevels`, `app.walkRoomAt`). Walls, columns, the plant and the reservoir tank are obstacles; beams are above the head.
- **What the room has.** Following the house's own per-room rules (`basement.electrics.rulesOfTheHouse`, measured: about 17.5 m2 per ceiling light and 4.2 m of wall per socket): 6 ceiling lights on 3 switches, a light and a switch for the stairwell, 10 sockets (2 for the pump sets on C4, 8 general on the new circuit C22), 2 smoke detectors (C8, linked with the living room's) and 2 Cat 6a data outlets. All designed.
- **The sump.** `cellar-floor-drain` and the stair-foot gully end in `cellar-sump`; `cellar-sump-pump` (typical 0.4 kW, described, not simulated) lifts it to the pressure line to the pool's waste line, so there is a `brick:feeds` path from every cellar drain to `sewer-connection`.
- **Not done on purpose.** The IFC ground slab is not cut. The load paths of the `structure` section are not recomputed.
- **Draw calls.** 122 in the default view (budget 134), 125 with the door open.
- **API and WebMCP.** `app.basement` (`rooms()`, `room(id)`, `elements()`, `door()`, `setDoor(s)`, `outside()`, `terrain()`, `why()`, `visible()`, `show(bool)`, `goDown()`); tool `get_basement`.

## Emptying the pool (`pool-drain.js`, `fixtures-basement.js`, `i18n/pooldrain.js`)

The drain pump in the cellar sends the pool water straight to the sewer. There is no tank. The plant is designed and stands along the south wall of the cellar: a tee on the pool's main drain, a suction pipe through the wall, the drain valve, the drain pump with dry-run protection, a check valve and a pressure line to the pool's waste line and the gully. The pump is in the cellar, not in the pool's own plant, because the cellar has the sump, the floor drain and the sewer line and the pool's plant has none of them; the suction is flooded (the pool lies above it). The page simulates the plant with typical values.

- **By hand, with several tools.** Switch the circulation pump off. Open the drain valve with the valve key (a square spindle: the bare hand does not turn it). Check the flow with the water gauge on the suction side. Switch the drain pump on. The Pool section lists the steps, the tool of each and the next hint.
- **The model.** The flow is where the pump curve (shut-off head 7 m) meets the pipe: 13.7 m3/h at the start and 12.0 m3/h at the end, about 3.4 h for the pool's 44.8 m3 (`poolDrain.routes`, `times`; the page shows what the clock gives). The level falls on the page clock, the water surface and the heat balance follow, an empty pool has no surface and the walker stands on the basin floor. The dry-run protection trips after 10 s without water; switching the pump off resets it.
- **Locks.** While the valve is open or the pump runs, the auto-fill is locked out. Below the skimmers (-12 cm) the circulation pump stays off.
- **Refill.** The reverse: close the valve with the key, pump off, open the pool fill valve by hand; the auto-fill tops the pool up from the mains at 1.2 m3/h. Check it with the gauge; switch the circulation pump on when the water is back at the skimmers.
- **Wrong order.** Harmless and explained: the pump on with the valve closed (trips), the valve open with the pump off (nothing moves), a key valve by hand (does not turn), the circulation pump left on (stopped).
- **Known limits.** In the data the pool's auto-fill valve (`pool-autofill-valve`) stands inside the box of the chlorine dosing pump (z 0.03 to 0.17 m against 0.075 to 0.625 m), so the crosshair often meets the pump first; the data is not changed, the check reads the make-up flow on the mains branch's own valve when the auto-fill valve cannot be aimed at. The buried pipe stubs are not pickable, so the water gauge on the suction side reads the drain valve, which carries the same flow.
- **API and WebMCP.** `app.poolDrain` (`state()`, `hint()`, `steps()`, `goal()`, `run(minutes)`, `useKey(id)`); tools `get_pool_drain`, `pool_drain_step`. Test: `check_building_pooldrain.mjs`.

## The house water reservoir (`reservoir.js`, `fixtures-reservoir.js`, `i18n/reservoir.js`)

The cellar holds a designed water reservoir for the house (data 2026-12-07, section `reservoir`, system `reservoir`): a 1000 l potable tank (4 persons x 125 l a day x 2 days, designed), a float valve with an air gap, a booster pump (typical 0.75 kW, 3 m3/h at 40 m) with a 24 l pressure vessel and a pressure switch (2.5 / 4.0 bar, typical), an overflow and a drain cock to the floor drain, and a bypass valve in the hall that rests closed. The set is piped between the water meter and `valve-main`; the old edge between them is replaced by two paths, so `valve-main` is supplied if either path is live (`rule-water-set-or-bypass`, handled like the gas changeover). Every cold fixture is reachable over `brick:feeds+` through the set and through the bypass.

- **States.** The pump (off, on, tripped), the valves and the bypass work like other devices (E, click, inspector); the level (`res-level`), flow and pressure are variables on the page clock. The water gauge reads level, flow and pressure on the tank, pump and switch.
- **Mains cut.** With the curb valve or the set's inlet valve closed, the house keeps its water from the tank: the level falls with the demand (500 l a day on average, 3 m3/h while a tap is open, designed), at zero the pump runs dry, its protection trips after 10 s and the fixtures lose water. With the mains back the float valve refills at 1.5 m3/h. The scenario `water-curb-closed` still lists what depends on the mains; the live state shows the house supplied until the tank is empty.
- **In the scenarios.** The bypass valve and the drain cock rest closed on purpose (`props.normallyClosed`): the pure scenario model counts them from that state, like the page, and counts the bypass as affected when the mains are cut (the data's sets do). With the pump's supply cut and the bypass closed, `valve-main` is dead, so the whole cold-water side is affected.
- **Simplifications.** Any open tap draws the 3 m3/h peak; the pressure is 4.0 bar at rest and 3.25 bar while the pump runs, not a real pressure cycle.
- **API and WebMCP.** `app.reservoir`; tools `get_reservoir`, `run_reservoir`. Test: `check_building_reservoir.mjs`.

## Brick (services data 2026-12-09, section `brick`, `brick.js`, `brick-ui.js`, `i18n/brick.js`, `check_building_brick.mjs`)

The 2026-12-09 services data carries Brick 1.5.0 (https://brickschema.org) next to the `sys:` terms. Nothing of the 2026-12-08 data changed; the additions are a `brick` field on the things that have a class and on 11 systems, a `rec` field on the rooms, and the top-level `brick` section (the classes with Brick's own label and definition, the points, what has no class and why, the nine queries, the result of Brick's shape check, a short `note` for readers and a `technicalNote`). The data's own `SCHEMA-1209.md` says the rest. The counts are in the data (`brick.counts`); the page and the check read them.

- **What is typed.** A thing keeps its `sys:` type and has a Brick class in addition. A specific class is given where the thing IS that kind of thing by Brick's own definition (breakers, luminaires, valves, pumps, tanks, meters, PV panels, thermostats, sensors, routers ...). Where Brick has none but the definition of `Equipment`, `Electrical_Equipment` or `ICT_Equipment` is true (sockets, junction boxes, RCDs, outlets, appliances, sanitary fixtures), the thing gets that generic class; the inspector and the class lists say so ("A generic Brick class: Brick has no more specific class for this kind of thing"; the data carries no reason per generic type, only the sentence in `technicalNote`). The rest have none (pipes, fittings, structure, pool parts, furniture), and `brick.unmapped` gives the reason for each type; the page shows that reason where it would show the class and does not invent one.
- **Places** carry RealEstateCore classes (`rec:`: Hallway, Office, CookingRoom, Level, BasementLevel ...) because every Brick Location class is deprecated since Brick 1.4.
- **Points are simulated.** The points (`pt-<variable>-<owner>`) stand for state variables of the page's models (a room's air temperature, a breaker's On Off Status, the level of the reservoir). `simulated` is true on all of them; `virtual` says that no device of the house observes the point. No value is stored: the page reads the state variable now. State variable instances whose owner has no Brick or RealEstateCore class got no point (`brick.pointsSkipped`).
- **Brick's own words are quoted, in English.** A class label, a definition and a class name come from Brick.ttl and are not translated. The page marks them: an element with `lang="en"` and `data-quoted="Brick 1.5.0"`, and a line "Quoted from Brick 1.5.0, in English." The words around them go through `t()` with es and de entries (`i18n/brick.js`); the translation audits skip elements that carry `data-quoted`, and nothing else (the data's own note, the reasons and the query titles have es and de texts of their own).
- **The inspector** (`registerInfo` in `brick.js`, a `details.sec` in `.ins-more`): a thing with a class shows the class label, the parent classes as the data lists them, the class IRI, Brick's definition, a button that selects all things of the class, and its points (variable, Brick class, QUDT unit, "simulated", the observing device or "no device of the house observes it (virtual)", and the value now). The value is read from `app.statevars` (`getValue`) and rewritten while the card is on screen when a value, a state or the supply changes. A thing without a class has one quiet line with the reason. A room (the cellar too) shows its RealEstateCore class and its points. Cables and pipes have no Brick card. The parents are shown as a list, not as one chain: with multiple inheritance (an isolation valve is both a Valve and HVAC equipment) there is no single chain.
- **The Brick section of the Services panel** (`brick-ui.js`, `app.brickUi`): the data's short `note`, `technicalNote` behind a collapsed "Technical notes" disclosure, the counts (things with and without a class, classes used, points, systems typed, places), a switch "Colour the things by Brick class" with its legend, the classes used in three lists (things, points, systems and collections) with their counts, the types without a class with their reasons, the result of Brick's own shape check, and a link to brickschema.org. A click on a class uses the page's result highlight: the things of the class are lit in 3D and listed in Results (`app.resultPicks`); for a point class it selects the things that own the points, for a system class the classed members of the system. The shape check is stated from the data's numbers (`brick.validation`: the results on `brick:feeds` edges and those in Brick's own file, each shape with the tool's own English text, quoted). The page never says "valid", "conforms" or "compliant" about the model.
- **Colour by class** (`app.brick.setColour(on)`): the services things take the colour of the root of their class (electrical, HVAC, lighting, valves, meters, safety, ICT, water, photovoltaics, other equipment) and the things without a class are grey (the generic `Equipment` goes to other equipment, `Electrical_Equipment` to electrical, `ICT_Equipment` to ICT). It writes `modeHex` of each thing (the field the structure colour modes use) and refreshes the thing in the batch it already lives in, so it adds no draw call. The things are inside the walls: X-ray shows them. Reset view puts the colours back.
- **Ready queries.** The category Brick has the data's queries 97 to 105. Their text is the data's except the one language value of `VALUES ?lang { "en" }` (the data names it: `langValue`), which follows the page language like `${L}` in the other examples, so the labels come out in English, Spanish or German (`check_building_brick.mjs` compares the text with `brick.queries[].sparql` with only that value replaced and runs each query in the three languages for its `expectedRows`). The titles and descriptions have es and de. `PFX` in `examples.js` has `rec:` for them.
- **WebMCP.** `get_brick` (read only, `brick.js`, registered by `delegatedTools()` in `webmcp-modules.js`): without arguments the summary, the classes with their counts, the types without a class and the shape result; with `id` a device or room: its class (or why it has none), the definition (quoted), the parents and its points with their values now; with `class` the things of that class. Results are English.
- **Not done on purpose.** The model is not called Brick compliant or valid. No `brick:lastKnownValue` is written. `brick:feeds` stays on every supply edge, also where an end has no class. The class hierarchy is not walked on the page: the parents are the data's list.

## Clear walkways (data 2026-12-08, section `clearways`, `check_building_clearways.mjs`)

No pipe, duct, cable or conduit of the services file crosses a place where a person walks. The rule is in the data (`clearways.rule`) and is the same in the generator
(`clearways.py`, `checks.py`) and in the gate: between 0.10 m and 2.00 m over the walking surface (top of the screed, the cellar floor, the nosing line of the outside
stair) and farther than 0.30 m from a wall of the room, no run segment passes. The gallery counts only where the roof underside is at least 1.80 m over its floor and not
over the opening in its floor; the spiral stair and the door openings count whole. The walls of the ground floor are the model's own (`clearways.walls`): the hall is open
to the kitchen and the living room along y 4.01. Three exceptions, each listed in `clearways.exceptions`: X1 within 0.30 m of a wall (the run follows the wall), X2 within
0.45 m in plan of one of the two nodes the run connects (the tap, drop or rise at the fixture), X3 within 0.15 m of a cellar beam or column. The 2026-12-07 file had five runs
that broke it (the reservoir's supply and return and the hot-water pipe across the hall, the antenna bonding cable across the hall at 0.45 m, the water service across the cellar
at 1.64 m); `clearways.rerouted` has their old and new paths. The page draws what the data says; nothing in the page changed for this.

## Analysis panes

Four rail entries hold the analyses: **Structure** (`structure`, the finite element model of the load-bearing structure), **Bridges** (`bridges`, 2D heat conduction on junctions),
**Wind** (`wind`) and **Equations** (`equations`, every formula the page computes with, from the graph). Thermal bridges have their own entry because the Thermal panel is the room
model of a day and a junction is a different model with its own inputs; the equations have their own entry because they belong to every model of the page, not to one pane.
The rail now has thirteen entries: on a desktop it scrolls when the window is short, on a phone eight are in view and the bar scrolls sideways (nothing was dropped).

Conventions the analysis modules share (structure, bridges, wind):

- **Mount point.** Each pane is in `building.html` with a `.pane-head` and one body element: `#feaSec` (structure), `#bridgeSec` (bridges), `#windSec` (wind), `#eqSec` (equations). A module fills its
  body the first time its pane opens: `shell-init.js` imports `structure-ui.js`, `bridges-ui.js`, `wind-ui.js` or `equations-ui.js` then and calls its `openStructurePane(body)`, `openBridgesPane(body)`,
  `openWindPane(body)` or `openEquationsPane(body)` (called again on every opening: return early when the pane is built). Nothing of an analysis is imported or allocated at boot. `wind-ui.js` is a placeholder for its owner to replace.
- **Strings.** `i18n/analysis.js` has the rail labels and the texts of structure, bridges and equations; `i18n/wind.js` is the wind pane's pack (both are in `PACKS`).
- **Vocabulary.** Terms: `an:` = `https://w3id.org/rete/cad/analysis#` (`fea/analysis.ttl`, labels and comments in en, es, de). Instances of this house (models, runs, members, load cases, results):
  `ax:` = `https://w3id.org/rete/cad/fzk-haus/an/`, with a prefix per module in the local name (`ax:fea-...`, `ax:tb-...`, `ax:wind-...`). Equations and their symbols: `eqn:` = `https://w3id.org/rete/cad/equations/`.
  Reused as they are: `prov:`, `qudt:`, `unit:`, `quantitykind:`, `sosa:`, `bot:`, and the house's and the services' own IRIs for the things a result is about.
- **A run** is a `prov:Activity` and an `an:Run`: `ax:<module>-run-<n>` with `prov:startedAtTime`, `prov:endedAtTime`, `an:solver` (name and version as text), `an:inputHash`, `an:status` (`verified`, `unverified`, `failed`),
  `prov:used` every input it read (the model `ax:<module>-model`, each overridden input, each `eqn:` equation it evaluates), `prov:wasAssociatedWith ax:page`. A result is a `sosa:Observation` and an `an:Result` with
  `sosa:hasFeatureOfInterest` (the member, section or facade, which links to the building element with `an:idealises`), `sosa:observedProperty`, `sosa:hasSimpleResult`, `qudt:unit`, `prov:wasGeneratedBy` the run, and `an:byEquation` the
  equation that produced it. A value the user changed is an `an:Override` (`an:ofInput`, `an:defaultValue`, `an:value`) that the run `prov:used`. Everything simulated carries `an:simulated true`.
- **The analysis graph.** `analysis-graph.js` owns `app.analysis`: `registerPart(id, () => ntriplesText)` adds a module's triples, `touch(id)` marks them changed, `nt()`, `stats()`, `graph()`. The Queries store `analysis` is the house and
  services graph, the tracked `fea/analysis.rete` and every registered part in one store, rebuilt when a part changed and someone asks. Keep a part small: summaries and per-member or per-facade results, never one node per mesh node.
- **Equations.** One Turtle file per owner in `docs/building/fea/`: `equations.ttl` (structure, heat conduction, materials, loads), `equations-page.ttl` (the page's older models), `equations-wind.ttl` (the wind model: its owner fills it).
  `fea/build.sh` builds all of them with the ontology and the material table into the tracked `fea/analysis.rete`; `check_building_fea_static` fails when the tracked file is not what the sources build. The pattern, with every term in `fea/analysis.ttl`:

  ```turtle
  eqn:wall-u-value a an:Equation ;
    rdfs:label "Thermal transmittance of a layered wall"@en , "..."@es , "..."@de ;
    rdfs:comment "..."@en , "..."@es , "..."@de ;
    an:latex "U = \\frac{1}{R_{si} + \\sum_j d_j/\\lambda_j + R_{se}}" ;
    an:contentMathml """<math xmlns="http://www.w3.org/1998/Math/MathML"><apply><eq/><ci>U</ci><apply><divide/><cn>1</cn><apply><plus/><ci><msub><mi>R</mi><mi>si</mi></msub></ci><apply><sum/><bvar><ci>j</ci></bvar><apply><divide/><ci><msub><mi>d</mi><mi>j</mi></msub></ci><ci><msub><mi>λ</mi><mi>j</mi></msub></ci></apply></apply><ci><msub><mi>R</mi><mi>se</mi></msub></ci></apply></apply></apply></math>""" ;
    an:domain an:HeatConduction ;                       # the model family (a class of fea/analysis.ttl)
    an:implementedIn "fea/heat2d.js solveHeat()" ;       # the module and function that really computes it
    an:assumption "one-dimensional steady flow, homogeneous layers"@en , "..."@es , "..."@de ;
    an:validity "..."@en , "..."@es , "..."@de ;        # the range it holds in, when there is one
    dcterms:source "EN ISO 6946" ;                      # only when certain that the source says this
    an:hasSymbol eqn:wall-u-value.U , eqn:wall-u-value.R_si , eqn:wall-u-value.d_j , eqn:wall-u-value.lambda_j , eqn:wall-u-value.R_se , eqn:wall-u-value.j ;
    an:output eqn:wall-u-value.U .
  eqn:wall-u-value.lambda_j a an:Symbol ;
    an:symbol "λ_j" ; an:latexSymbol "\\lambda_j" ; rdfs:label "thermal conductivity of layer j"@en , "..."@es , "..."@de ;
    qudt:hasQuantityKind quantitykind:ThermalConductivity ; qudt:unit unit:W-PER-M-K ;
    an:role "input" ;                                   # input, output, constant, parameter or index
    an:valueFrom <https://w3id.org/rete/cad/sys#lambda> ;   # the property whose value in the graph feeds this symbol, where one exists
    an:value 0.035 .                                    # only for a constant or a fixed parameter of the code
  ```
  Rules a check enforces (`check_building_fea_static`): an equation has `an:latex`, `an:contentMathml`, labels and comments in en, es and de, `an:implementedIn` naming a file that exists, at least one output and
  a symbol node for every identifier; a symbol has `an:symbol`, a label in three languages, `an:role`, and (unless its role is `index`) a quantity kind and a unit that are in the list of QUDT terms the check carries.
  The formula is **strict content MathML** in this subset: `apply`, `eq`, `approx`, `lt`, `gt`, `leq`, `geq`, `plus`, `minus`, `times`, `divide`, `power`, `root` (with `degree`), `exp`, `ln`, `log` (with `logbase`),
  `sin`, `cos`, `tan`, `arcsin`, `arccos`, `arctan`, `abs`, `min`, `max`, `sum` and `int` (with `bvar`, `lowlimit`, `uplimit`), `diff` and `partialdiff` (with `bvar`, `degree`), `piecewise` (`piece`, `otherwise`), `and`, `or`,
  `vector`, `matrix`, `matrixrow`, `transpose`, `ci`, `cn`, `pi`, `exponentiale`, `infinity`, and `csymbol` for a named function that is none of these. An identifier with a subscript is
  `<ci><msub><mi>R</mi><mi>si</mi></msub></ci>` and its symbol node has `an:symbol "R_si"` (base, underscore, subscript; a superscript label `^`): the check matches every `ci` to a symbol of the equation.
  The page turns the content MathML into presentation MathML and lets the browser draw it (`fea/mathml.js`); the LaTeX is for people who copy the formula.
  A run says `prov:used eqn:wall-u-value`; a result says `an:byEquation eqn:wall-u-value`. The Equations pane lists what `SELECT` finds; the inspector shows the equation of a selected result with the current values of its symbols.

## Equations (`equations-ui.js`)

The Equations pane lists every `an:Equation` of the tracked `fea/analysis.rete` (all the sources of `fea/build.sh`: the finite element analyses, the page's older models, the wind model). Each entry shows the label and the
model family (`an:domain`) in the page language and the formula drawn with native MathML (`fea/mathml.js` turns the content MathML into presentation MathML; there is no new library). A search box, a filter by model family and one by
module (the first word of `an:implementedIn`) narrow the list; a counter says how many equations and symbols are shown. Opening an entry shows the meaning, the model family, the module and function that compute it, the source
(only when the graph has one: otherwise it says that the formula is what the code computes), a button that copies the LaTeX, the table of symbols (symbol, meaning, quantity kind, unit, role, supplied by, value), the assumptions and the
validity, and "Used by": the runs of this session that `prov:used` it (read from the store `analysis`, built when the entry opens) and the other equations that share a quantity kind with one of its symbols. A symbol with an
`an:valueFrom` has a link that runs "where does this value come from" (every thing of the graph that carries that property, on the store `analysis`, shown in the Results tab); its value is the one of the selected thing when
the thing carries the property (or its material class does), else the range of the values the graph holds, and the cell says which. An equation whose `an:implementedIn` is a test or a check is marked as a textbook formula used only as a check.

- **Add an equation:** write it in the pattern of "Analysis panes" (`fea/equations*.ttl`), run `bash docs/building/fea/build.sh`, nothing else: the pane, the tools and the queries read the graph. A symbol gets its current value only through `an:valueFrom`
  (a property of the graph) or `an:value` (a constant of the code).
- **For other panes (the inspector):** `app.equations.card(resultIri | [equationIris], { values, context })` returns a DOM node at once (it has `.ready`) with the formula and one line per symbol with its meaning, quantity kind, unit and
  current value: `values` is `{ symbolName: number }` for what the caller computed, `context` is `{ element, material, run }` (IRIs) the graph values are read for. A result is an `an:Result` with `an:byEquation`, or a run (then the equations it used).
  Also `app.equations.list(opts)`, `get(iri)`, `forResult(x)`, `resolve(symbol, context)`, `show(iri)` (opens the pane on one equation). `app.equations` exists from boot as a stand-in that loads `equations-core.js` on first use.
- **Files:** `equations-core.js` (the API), `equations-ui.js` (the pane), `source-text.js` (the words around a cited standard, in the page language), `equations-tools.js` (WebMCP `list_equations`, `get_equation`, `equations_for_result`), `i18n/equations.js`. Five ready queries are in `examples.js` (category Equations, store `analysis`): equations used by the latest run, where a result
  value comes from, all equations that use thermal conductivity, equations by model family, symbols without a graph property. The Validate tab has one more shape set, "Equations and analyses" (`fea/shapes.ttl` on the store `analysis`).
- **Limits:** a symbol's value is read by one query per property and is only as good as the graph: a symbol with no property says so ("set by the model code"); the quantity kinds and units are shown by their QUDT names (no QUDT labels in the file);
  "used by" lists runs only after an analysis of this session wrote one; the first open of an entry builds the `analysis` store (about a second). Check: `check_building_fea_equations.mjs`.

## Structure results view (`fea-view.js`)

The 3D result view of the structural analysis (simulated: a linear small-strain model for illustration, not a design check). `initFeaView()` defines `app.feaView`; it needs a finished run of `app.fea`.
`show(opts)`, `update(opts)`, `hide()`, `dispose()`; `opts` = `{setId, quantity, scale | 'auto', ghost, diagram: null | 'N' | 'V' | 'M', diagramScale, reactions, members, plates, quality, xray, range}`.

- **What is drawn.** Members as one merged mesh of rectangular tubes of their real section along the deformed centreline (`frameDeformed`, the exact beam curve, 4 points per frame element), slabs as one
  mesh from the shell nodes (displaced by `scale` times `u`), the undeformed model as low-opacity lines (members, slab outlines, wall feet), N/V/M ribbons (ordinate scaled so the largest is 0.8 m, times `diagramScale`;
  M is drawn on the tension side), reaction arrows (soil springs and fixed nodes summed per 1 m cell, length by force, the three largest named in the legend), and a yellow outline of the selected member or slab.
- **Quantities.** Members: `disp`, `w`, `N` (signed), `V`, `M` (largest of the two planes, per frame element), `sigma`, `utilisation`. Slabs: `disp`, `w`, `mx`, `my`, `mxy` (signed), `vm` (= `sigma`, von Mises of the worse face), `utilisation`.
  A type without the quantity is grey. Sequential quantities use a cividis-like map, signed ones a blue-white-orange map symmetric about 0 (both colour-blind safe). `legend()` / `renderLegend(el)` give title, unit, min, max and a note; the bar is
  mounted by itself in `#feaLegend`. Stress-like ranges are clipped at the 99.5th percentile and the note says so. `scale: 'auto'` makes the largest displacement about 0.4 m.
- **Cost.** Nothing exists while the layer is off: no geometry, no pickable, no listener on the canvas, nothing in the scene (checked: draw calls, triangles, geometries and scene children after `hide()` equal those before `show()`).
  While on at most 6 draw calls (members, slabs, ghost, diagram, reactions, selection). `stats()` = `{drawCalls, triangles, vertices, bytes}`. The scale slider only rewrites positions. `quality: 'low'` (the default on a phone) uses 3 points per element and 4 stations per diagram.
- **Probing.** The layer registers no pickables (that would fly the camera to its box at each click). While shown it listens to the canvas: a click whose ray meets a member or slab nearer than the first visible element of the house emits
  `app.emit('feapick', {kind, id, setId, point, values})` and outlines the entity; any other click reaches the house as before. Section cuts apply (the materials carry the shared planes); `xray: true` turns the house x-ray on while the layer is shown.
  Also `entityAt(point3, tol)`, `select(id | null)`, `probe(hit)`.
- **Limits.** Section orientation is not rotated with the deformation (the tubes keep their undeformed axes); member ends are open; the diagram of a member is drawn in one plane (the one with the larger ordinate); the selection outline is a 1 px line.
  Strings are in `i18n/structure.js`.

## Material analysis properties (`fea-materials-ui.js`)

The block "Analysis properties" shows, for a material that has an analysis class, the numbers the structural and thermal analyses take for it. It is labelled simulated and assumed: nothing in it is measured or product data.
It is in the Materials panel (the card of a material, after Properties) and in the inspector of an element whose material has a class (a rafter shows timber, a slab concrete).

- **Reading it.** The assumed class comes first, with its reason and a chip: *from the data* when the services file names it, *assumption* when it is this page's guess. Then one row per property (E, G, nu, density, conductivity, specific heat, strengths, the stiffness factor of concrete):
  value, unit and an origin chip: *data* (density, conductivity and specific heat come from the services data, and the row says whether that file calls them typical, assumed or read from the IFC), *standard value* (the tabulated value of a named class; only
  these rows show a source), *typical* and *assumption* (no citation), *derived* (G from E and nu). Below: the simplification of the class (timber used along the grain only, uncracked concrete, masonry as one homogeneous material), the other classes one can choose,
  and "Used by" when `app.fea.usage(materialId)` exists.
- **Changing a value.** Type a positive number in a row, or pick another class; Reset is per row, per material and for all. "What you changed" lists each override with its default and new value. A change applies to the next run of the analyses; runs already made keep their values.
- **The record.** Each override is an `an:Override` of the part `fea-materials` of the analysis graph (`an:onMaterial`, `an:ofInput`, `an:defaultValue`, `an:value`, `qudt:unit`, time, `an:simulated true`) and is gone after Reset. Ready queries (category Cross-graph):
  "Material properties used by the analyses and where they come from" and "What did I override in the material properties" (store `analysis`). Tools: `get_material_properties`, `set_material_property` (`fea-materials-tools.js`).
- **Load.** `fea-materials-tools.js` is imported at page start and only registers the inspector provider and the two tools. `fea-materials.js` and the `.rete` table load the first time a material card or an inspected element needs them. Strings: `i18n/feamaterials.js`.
- **Adding a material or a class.** Edit `fea/materials.ttl` (the class and its property values with `an:origin`, or `an:assumedClass` and `an:alternativeClass` for a material of the data), then run `bash docs/building/fea/build.sh`. Nothing in the UI changes.
- **Limits.** Only the properties in the table can be changed; the surface resistances of the thermal sections are not in the block. A class change drops the values typed for the old class. Overrides are kept for the session, not saved.

## Thermal bridges (`bridges-*.js`)

SIMULATED: 2D steady conduction on sections cut from the services data, for illustration, not a building physics design check. Four sections, all cut through the south wall (`Wand-Ext-ERDG-4`) away from its openings:
`wall-plain` (the build-up `bu-wall-ext` layer by layer), `slab-edge` (the ground-floor wall on the cellar ceiling slab, with the floor build-up, the plinth insulation, the cellar wall and a 2 m soil block),
`window` (a plan section through the jamb of EG-Fenster-4: wall, timber frame, glazing) and `cellar` (the cellar wall meeting the floor slab on its blinding, in a soil block 1.5 m beside and below).
Each says where it is cut (plane origin, axes, extent in house metres) and which elements it idealises (`an:idealises`, the IFC guids or the `sys` ids).

- **Files.** `bridges-model.js` (pure: the sections, the grid, the evaluation; runs in node), `fea/bridges.js` (the closed-form relations the equations name), `bridges-run.js` (parameters, overrides, the worker, the cache per input hash,
  the analysis graph part `bridges`, `app.bridges`), `bridges-ui.js` (the pane), `bridges-paint.js` (the field on a canvas), `bridges-view.js` (the 3D plane), `bridges-tools.js` (`list_bridges`, `run_bridge`, `bridge_results`).
- **Formulation.** Rectilinear grid with a line at every interface (cells per interval 2, 4, 8, 16 and a largest cell 4 cm to 5 mm for refinement 1 to 4, soil graded), bilinear Q4 cells, films as Robin edges (`R` from the film table of
  `fea-materials.js`: 0.13 wall, 0.17 downwards, 0.04 outside), fixed temperature on the far soil edges, adiabatic cuts. U of a plain stack `1 / (Rsi + sum d/lambda + Rse)`; a position with block and mortar joints takes the
  area-weighted lambda as the page does. `L2D = Phi / (Ti - Te)` with Phi the heat flow through the room's (or the cellar's) boundaries. `psi = L2D - sum U_i l_i (Ti - T_i) / (Ti - Te)` over the plain parts with internal lengths,
  T_i the temperature on their other side (the factor is 1 with one indoor and one outdoor temperature, EN ISO 10211). `fRsi = (Tsi,min - Te) / (Ti - Te)` from a second solve with the film `mould` (0.25 m2K/W): an indicator, not a mould or
  condensation assessment, the threshold (0.70) is a typical value you set; it is not given where Ti and Te differ by less than 5 K or for the cellar.
- **Inputs.** Indoor 20 C (the page's typical room), outdoor the weather now or the data's design temperature (-12 C), cellar air 12 C (assumed, as the data's text says), ground 10.55 C (assumed, `10.5 + 0.3 (mean - 10.5)` of `thermal.js`
  with the monthly means of the data). Conductivity is the catalogue's; typing another value is an override (through `fea-materials.js` for the materials its table maps, otherwise kept by the pane), used by the next run and written
  to the graph as `an:Override` with the default; the run `prov:used` it.
- **Idealised.** The window frame position (the data has none: outer part of the block layer, no insulation return), glazing as a solid whose conductivity gives Ug (an assumption of the data), no spacer or cavities, the aluminium share of the
  frame dropped; the 5 mm between the cellar ceiling slab and the membrane filled with lean concrete; the plinth insulation stops at -0.20 m as in the data; no insulation or tanking on the cellar walls (none in the data); soil as a gravelly
  sand with the catalogue's assumed lambda; psi of `slab-edge` counts only the heat from the room air (the cellar's loss is not in it); psi of `cellar` depends on the size of the soil block.
- **Graph.** Per run `ax:tb-run-<n>` (`an:Run`, `prov:Activity`; solver `heat2d.js`, input hash, status `verified` only when the conservation error is below 1e-9 and the plain wall equals the page's U to 1e-9), the model
  `ax:tb-model-<section>` (`an:HeatConductionModel`), the section `ax:tb-section-<section>` (`an:Section2D`, `an:cutsElement`, `an:idealises`, `an:atPlane`), boundary conditions, parameters, and the results (`sosa:Observation`, `an:Result`
  with `an:uValue`, `an:L2D`, `an:psiValue`, `an:minSurfaceTemperature` with its point, `an:fRsi`, `an:heatFlowPerLength`, unit, `an:byEquation`). Ready queries: "Junctions by psi", "Minimum inner surface temperature and fRsi by junction".
- **3D.** "Show in 3D" puts a textured plane where the section is cut (off by default; no mesh, texture or material exists while it is off; at most 2 draw calls; clipped by the section tool like the house; never ray-tested).
  It sits inside the wall: use a section cut or x-ray.
- **Add a section.** Write a `secXxx(ctx, params)` in `bridges-model.js` that returns the rectangles (u0, u1, v0, v1, material, lambda), the boundaries, `classify` (which boundary each exposed face has), the reference reservoir, the plain parts,
  the plane and the elements, add its id to `SECTION_IDS` and a title, a note and the strings to `bridges-ui.js` and `i18n/bridges.js`.
- **Verification** (`check_building_fea_bridges_model.mjs`, node; `check_building_fea_bridges.mjs`, browser; default values, refinement 3):

  | check | result |
  |---|---|
  | plain wall U from the heat flow against the page's `thermalOf` | 0.291630 against 0.291630, relative difference 3e-13 (the data's declared computed value is 0.292) |
  | flux conservation, every section, refinements 1 to 4 | below 2e-12 |
  | psi of the plain wall | 0 (below 1e-9) at every refinement |
  | psi, plain parts 0.5 m longer | slab edge 4.8e-4, window 5e-6, cellar 7.5e-4 (relative change, limit 1e-3) |
  | psi at refinements 1, 2, 3 (4), W/(m K) | slab edge 0.1786, 0.1767, 0.1758 (0.1754); window 0.1494, 0.1314, 0.1209 (0.1162); cellar 0.7861, 0.7859, 0.7858 (0.7857) |
  | minimum inner surface temperature, fRsi (Ti 20, Te -12 C) | wall 18.79 C, 0.930; slab edge 17.43 C, 0.891; window 11.05 C, 0.618; cellar 11.60 C, not given |
  | time at refinement 3 in node (two solves and the plain wall run) | wall 55 ms (782 cells), slab edge 300 ms (12,726), window 37 ms (2,430), cellar 29 ms (5,467) |

  The window's psi converges slowly (a corner singularity where the frame meets the glazing: -12 %, -8 %, -4 % between levels); the page's default is refinement 3. These are values of the model, not of the building.
- **Limits.** 3D corners, moisture, thermal mass, convection and radiation in cavities, the spacer, fixings and mortar joints as bridges; the sections are one position each of the south wall, not every junction of the house.

## Structure (FEA) (`structure-ui.js`, `fea-run.js`, `fea-model.js`, `fea/`)

SIMULATED. A linear, small-strain static finite element model of the load-bearing structure, derived from the house graph and solved in the browser, in a Web Worker. It is for illustration: it is **not** a structural design check (no partial safety factors, no stability or buckling, no cracked stiffness, no connection design, no dynamics, no second-order effects). The pane (rail entry Structure) runs it, shows the results, the 3D view (`fea-view.js`, a layer that is off by default) draws them, and the whole analysis is written to the analysis graph (`app.analysis`, store "House + services + analyses" in the SPARQL tab).

- **What is modelled** (`fea-model.js describeStructure`): the four slabs (cellar floor, cellar ceiling, ground slab, upper slab) as flat MITC4 shell plates; the load-bearing walls as lines of vertical springs between the slabs (a wall is a support here, not a shell: its stiffness along its length is what matters for the load path, and a shell wall would need openings meshed); the cellar columns, the cellar downstand beams, the ridge beam (`First`), the eaves purlins, the rafters, collar ties, posts, trimmers and the four steel braces as 3D Timoshenko frame members with their real rectangular sections; the roof joints as pinned bearings (three translation springs, twist held); the ground under the cellar floor as Winkler springs, the XPS under the ground slab as springs; the foundation is the soil bed. 29 elements of the data are not modelled and each says why (`desc.notModelled`, shown in the pane).
- **Elements** (`fea/frame3d.js`, `fea/shell.js`, `fea/sparse.js`, `fea/fem.js`): 12-dof frame with Timoshenko shear and releases by static condensation, exact fixed-end forces and exact N, V, M and deflection between the ends; 24-dof flat shell (MITC4 transverse shear, Wilson-Taylor Q6 membrane, a small drilling penalty), locking free; springs and pinned links; direct envelope Cholesky on the diagonally scaled matrix with the better of four orderings, `pcg` as a check. A mechanism is reported with the node, its coordinates, the weakest mode and the members attached.
- **Loads** (`desc.loads`, each item says where it comes from): G1 self weight = density of the material (from the services data) x volume of the graph element, applied to the member that idealises it, so the model weighs exactly what the graph says (checked in every run); G2 permanent loads that are not structure (floor finishes from the build-ups, walls that bear nothing, lintels and wall heads, ring beams, the stair; the list of items in the pane says each one); Q imposed floor load; S snow on the roof (projected on the plan). Combinations: characteristic G + Q + S and ultimate 1.35 G + 1.5 Q + 1.5 psi0 S (EN 1990 fundamental combination, as inputs for illustration). Values are inputs in the pane and are labelled data, standard factor or assumption. The wind pressures of the wind analysis can be added as a case through `nodalNearest` items of the description (not wired in the pane).
- **Materials** (`fea-materials.js`, `fea/materials.ttl`): E, G, nu, strengths come from the tracked table (assumed class per material, each value with unit, origin and source only where certain); density from the services data. Simplifications are stated per class (timber used along the grain only, concrete uncracked, masonry as one homogeneous material). A value or a class can be changed in the Materials panel; the change is an `an:Override` in the graph and the next run uses it. Runs already made keep their values.
- **Results and the graph**: displacements, member end forces and N, V, M diagrams, slab moments and stresses, wall foot forces, reactions. Utilisation is the largest normal stress over the characteristic strength of the material class (an indicator). A run is a `prov:Activity` (`ax:fea-run-<n>`: solver, input hash, status verified or unverified, tolerances, parameters, the overrides and the equations it used). A result is a `sosa:Observation` per member and set (utilisation, N, M, V, stress, deflection), per slab (deflection, moment, utilisation, cracking indicator), per wall (force per metre) and per load case (total applied load and total reaction). The mesh is one summarised node; the full field stays in memory (and is the export of the 3D layer). Ready queries: members by utilisation, support reactions against the total load, which building elements the most stressed member represents, what changed between two runs, the parameters of each run. The equations of every result are in `fea/equations.ttl` and the Equations pane.
- **Where the time goes** (default mesh 0.3 m: 11,825 nodes, 70,950 unknowns, 10,345 shells, 1,209 frames, 6,129 springs): meshing 40 ms, assembly 170 ms, ordering 50 ms, factor 11 s, six solves 0.7 s, recovery 1.5 s, about 14 s in the worker; the factor holds 24.4 million numbers (195 MB), the result sets about 40 MB. The same inputs are not solved again (cache by input hash); a cancel is seen within 100 ms.

**Verification** (`check_building_fea_kernel.mjs`, no browser; `check_building_fea.mjs`, the page):

| Test | Result |
|---|---|
| Cantilever tip deflection P L3 / 3EI, tip rotation, Timoshenko P L / G As, torsion T L / G J, axial P L / EA | 1e-15 relative |
| The same cantilever along a 3D diagonal | 1e-13 |
| Simply supported beam, 5 q L4 / 384 EI and q L2 / 8; fixed-fixed beam | 1e-14 |
| Portal frame against an independent planar stiffness-method solver (sway, beam load, rotation) | 2e-15 |
| Hinge in a beam: moment 0; a hinge between two pins: reported as a mechanism with its node | exact |
| Membrane and bending patch tests on a skewed five-element patch | 6e-16 and 2e-15 |
| Shell element: symmetric, rank 18 of 24 (six rigid modes), rigid motion carries no energy | 1e-16 |
| Simply supported plate, thick (a/t = 20) against the Reissner-Mindlin Navier series: 4x4, 8x8, 16x16 meshes | 2.3 %, 0.53 %, 0.13 % |
| The same, thin (a/t = 100) against Navier: observed order | 2.3 to 2.5 (locking free) |
| Clamped plate centre deflection 0.00126 p a4 / D | 0.29 % |
| Slab on four columns: self weight = rho g V, reactions = loads, direct and pcg solutions | 1e-10, 1e-13 |
| 1D multilayer wall = analytic R sum (thermal kernel) | 2e-14 |
| House, every case and combination: global equilibrium, residual, strain energy against work | 2e-6 worst (relative), 1e-10, 4e-12 |
| House: self weight of the model against density x volume of the graph | 2e-15 |

Plausible values of the house run (default parameters, ultimate combination): largest displacement 65 mm at the east end of the roof (rafters at about L/110 to L/130 under the factored load), slab deflections 5 mm, cellar floor moment 141 kNm/m with a cracking indicator of 4 (the uncracked section is assumed; it would crack), ridge beam `First` at a utilisation of 1.8 (43 MPa against 24 MPa bending strength of the class), reactions 7,938 kN against 7,938 kN applied, the whole structure weighs 4,544 kN. These come from a model with the assumptions above and are not findings about the real FZK-Haus.

**Limits.** Linear and small strain; flat shells with a drilling penalty; walls are springs, not shells; no timber orthotropy across the grain, no creep or load duration; concrete uncracked; masonry homogeneous; eccentricities between the roof members are ignored except the pinned arms at the bearings; the ground is Winkler springs that also take tension; no foundation settlement; the combination factors are inputs, not a code check. Not modelled: 29 small elements (listed with their reasons in the pane).

**How to add** a material or class: edit `fea/materials.ttl` and run `bash docs/building/fea/build.sh`. A load case: add items to `desc.loads` in `fea-model.js` with their source and origin; `fea/mesh.js` has the case of each item kind. An equation: the pattern above, in `fea/equations.ttl`. A WebMCP tool: `fea-tools.js` (`list_analyses`, `run_structure`, `get_structure_results`, `structure_materials_used`).

## Wind (`wind*.js`, `i18n/wind.js`, `fea/equations-wind.ttl`)

SIMULATED: a real three-dimensional flow of the wind round the house, computed in the browser, shown in 3D, with its equations and results as linked data. It is a coarse, illustrative large-eddy-style
run at a much lower effective Reynolds number than real wind: it shows the pattern of the flow and relative pressures, not a wind-engineering assessment. The layer is **off by default**: nothing of it is
imported at boot except `wind-tools.js` (the WebMCP tools and the ready queries), the Wind pane imports the simulation when it opens, and no worker, grid, ray test or mesh exists until Run is pressed.
With the layer off the default view draws the same calls (122, budget 134) and holds the same memory; `reset` takes everything away again.

| Module | Owns |
| --- | --- |
| `wind-solver.js` | the lattice Boltzmann solver: D3Q19, BGK collision, Smagorinsky closure, bounce-back walls, slip, inlet and outlet faces, porous cells; typed arrays only, no DOM |
| `wind-voxel.js` | the grid aligned with the wind and the voxelising of triangles (a closed shell, flood fill from outside, leak detection and thickening), ellipsoids and oriented boxes, porous or solid |
| `wind-model.js` | units of the lattice, the logarithmic inflow, the schedule of a run, the readings of a field (probe, Cp one cell outside a surface) |
| `wind-runner.js`, `wind-worker.js` | the run as messages: a module Web Worker, or the page's own thread in slices of 60 ms when workers are missing |
| `wind-scene.js`, `wind-surface.js` | what the run reads of the page (the IFC triangles, the crowns, the fence, the rooms) and the pressure on the outside of the house: pieces of at most 0.65 m, groups (facade, roof plane, window, door, element), mean Cp and Pa |
| `wind.js`, `wind-ui.js`, `wind-view.js`, `wind-colors.js` | the controller and `app.wind`, the pane, the 3D layer (skin, streamlines, tracers, cut plane with arrows, the garden at 1.5 m, the box, the probe marker), the colour maps (viridis for speed, RdBu for Cp: both colour-blind safe) |
| `wind-graph.js`, `wind-tools.js` | the run as RDF (a part of the analysis graph), the tools `run_wind`, `get_wind`, `get_wind_cp`, `get_wind_pressures`, `probe_wind`, `set_wind_view` and five ready queries |

**Method.** A lattice Boltzmann solver, because it is local and explicit (no pressure solve, no matrix), second order accurate with the simplest wall rule, and fast on plain typed arrays: about
14 million cell updates per second on one thread. D3Q19 with BGK collision and the Smagorinsky subgrid closure (`tau` from the non-equilibrium momentum flux, `Cs` 0.14), molecular `tau0` 0.508. There is
only this CPU path (the checks run on software GL); no GPU path was built. The grid follows the wind: its x axis is the way the wind blows, so a new direction is a new voxelisation and a new run, and a change
of speed only rescales (see below). The box is 2.2 house heights upstream, 5 downstream, 2 on each side and 2.2 above the ridge (the blockage is higher than the guidelines for wind engineering say;
a smaller box was tried and moved the mean Cp of the cube by 0.1, so this is the least that held). Faces: inlet with the logarithmic profile `U(z) = U10 ln((z + z0) / z0) / ln((10 + z0) / z0)` (z0 0.3 m, a garden with scattered trees and houses:
ASSUMPTION, selectable from 0.03 to 1 m), outlet at the free-stream pressure, top and sides free-slip, the floor free-slip too (the ground's friction is in the inflow profile, a frozen boundary layer),
the house and the stairwell-free terrain at the pad level as no-slip walls. One lattice velocity stands for the wind speed at 10 m (`u_L` 0.07, Mach about 0.12), so a cell is `h` metres, a step `h u_L / U10` seconds and
a pressure `rho_air (U10 / u_L)^2 (rho - 1) / 3` pascal.

**What is in the grid.** The IFC elements as they are drawn now (18,000 triangles: walls, slabs, roof, windows, doors; the stair and railings inside are swallowed by the solid), the 8 trees and 34
shrubs of the land layer as porous ellipsoids (drag `k = Cd a / 2`, `Cd` 0.2, leaf area density 1.2 per metre in leaf, 0.25 bare by the day's phenology, 0.8 for a shrub: typical values) and the 93 fence sections as
a screen of loss coefficient 1.5 over one cell (ASSUMPTION, about half open). Left out: trunks (thinner than a cell), the terrain relief (under 0.3 m: the floor is the pad level), the pergola, the
terrace furniture, the pool and the outside cellar stairwell (below grade), the PV modules and the weathervane. The shell is closed by flood fill from outside; when it leaks (a window left open, a gap of
more than a cell) it is thickened by one cell at a time (twice at most) until the rooms stay solid: the pane says how often. A window is a surface of the house: nothing flows through it.

**Resolution and time** (the `low`, `medium` and `high` cells of 0.8, 0.5 and 0.4 m; measured in the Playwright container on one thread; 10 convective times of spin-up, then 10 of averaging, a convective time `T*` being the house height over the wind at that height):

| Resolution | Cell | Grid (wind from 251 degrees) | Cells | Step | Run (20 T*) | Worker memory | Page heap | Effective Re |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| low | 0.8 m | 82 x 54 x 28 | 123,984 | 10 ms | 30 s | 26 MB | 228 MB | 187 |
| medium | 0.5 m | 120 x 80 x 40 | 384,000 | 30 ms | 153 s | 78 MB | 290 MB | 301 |
| high | 0.4 m | 150 x 100 x 50 | 750,000 | 54 ms | 353 s | 149 MB | 368 MB | 378 |

**Why the default is low.** The first answer should come in about half a minute on any machine, a phone included (low is the only level a phone allows: its grid cap is 450,000 cells), and the pattern it shows (windward facade pressed, leeward facade and roof sucked, the strongest garden wind at the corners) is the same at medium and high: the facade means move by under 0.1 in Cp between the levels. Medium takes about 2.5 minutes and high about 6, so they are the user's choice, in the pane, for a run that is to be looked at longer. The auto-downgrade of the page's own quality can step in while a run takes the cores; that is the page's rule, not the simulation's.

The box and so the cell count depend on the wind direction (the grid follows it). One wind direction is one run; the same run serves every wind speed. The numbers are of a shared machine (other containers running), so a quiet one is faster.


**Results.** Velocity (streamlines, tracer particles released upwind and moved at the real speed times `max(1, 6 / U10)`, arrows on a cut plane that moves: horizontal, along or across the wind, speed or speed against the
undisturbed wind or Cp), the speed at 1.5 m over the garden (and the ratio to the undisturbed logarithmic wind at that height: the usual speed-up ratio), the pressure coefficient `Cp = (p - p_inf) / (1/2 rho U_H^2)`
painted on the house (blue suction, red pressure, one cell outside the surface, `U_H` the wind at the ridge height) with per-facade, per-roof-plane, per-window and per-element means, the probe (a click: speed, the
direction it comes from, pressure in Pa, Cp, height, speed against the undisturbed wind). The values are instantaneous while the flow develops and **means over the averaging window** after the spin-up; the pane says which.
Reduced motion: the tracers stand still, the streamlines show the flow, and nothing is drawn while it rests. The flow is computed at one effective Reynolds number (a lattice property, reported by the run: a few hundred to
a few thousand; real wind round a house is about 10,000 times higher), so Cp is the same for every speed of one direction: **a change of speed rescales the pressures (by the speed squared) and the velocities at once, a turn of
more than 5 degrees makes the result stale** (and starts a new run when "Run again when the wind turns" is on). The wind is the weather's (`app.weather.now()`, speed at 10 m and the direction it comes from, the site's north
applied) by default, or set by hand (an override in the graph); below 0.05 m/s there is no flow.

**Couplings.** `app.wind.pressures()` returns the mean pressure in Pa of every facade, roof plane, window and door (and element) with `referenceDynamicPressurePa` and `referenceHeightM`: for the FEA lead's wind load
case. `app.wind.useInAir(true)` (a checkbox in the pane, off by default and labelled) gives `air.js` the mean pressure of each opening in place of `q Cp` of its table (`app.air.setWindPressures(map)`, `windOverride()`);
off, the air model and its checks are as before; reset puts it back.

**Linked data.** The run is a `prov:Activity` and `an:WindRun` (`ax:wind-run-N`) in the analysis graph (`wind-graph.js`, the store `analysis`): the parameters as QUDT quantity values (`an:windSpeedAt10m` M-PER-SEC, the
direction, `an:windRoughnessLength`, `an:windCellSize`, the box, `an:windTimeStep`, the steps and the averaging window, `tau0`, `Cs`, the effective Reynolds number), where the wind came from (the weather's
`wx:prop-wind-speed` and the day's observation, or two `an:Override`s), the building elements and garden items it voxelised (`an:windVoxelises`), results as `sosa:Observation` + `an:Result` (`an:WindMeanPressureCoefficient`,
`an:WindMeanWindPressure` in Pa, the reference dynamic pressure, the strongest garden wind with `an:windAtX`, `an:windAtY`) about the house's own IRIs (windows, doors) and about `ax:wind-surface-*` (facades and roof planes, with
`an:windConsistsOf` their elements), `an:byEquation` and `prov:used` the equations, `an:simulated true`, `an:status unverified` (no measurement exists to compare this run with; the method is verified by the solver check). Only
the last run is kept; under 2,000 triples, no cell is a node: `app.wind.exportField()` (the pane's button) downloads the whole field as one JSON (float32 in base64: speeds in m/s, pressure in Pa, the solid mask, the grid frame).
`fea/equations-wind.ttl` holds the 17 equations the solver really computes (collision, forcing, drag, equilibrium, projection, density, velocity, pressure, viscosity, Smagorinsky, bounce-back, inflow profile,
dynamic pressure, Cp, speed-up, time step, effective Reynolds number), each with LaTeX, strict content MathML, assumptions, validity, symbols with QUDT kind and unit, a source only where it is certain (Qian,
d'Humieres and Lallemand 1992; Guo, Zheng and Shi 2002; Smagorinsky 1963; Hou et al. 1996; Ladd 1994) and `an:implementedIn` the function. Ready queries (Queries panel, "Wind"): facades and roof planes by mean Cp, windows on
the windward side, where the pedestrian-level wind is strongest, the parameters of the last run, the equations it used; they run on the `analysis` store after a run. `app.wind = { state(), conditions(), setConditions(), start(), run(),
pause(), resume(), reset(), results(), pressures(), windowPressures(), probe(p), show(), summary(), exportField(), useInAir(), formulas(), view(), viewStats(), memory(), constants }`, event `wind`.

**Verification.** `check_building_wind_solver.mjs` (node, no browser): 

| Test | Result |
| --- | --- |
| mass in a closed box with a moving lid | relative drift 1.1e-10 (double), 1.4e-8 (single) |
| plane Poiseuille flow against the parabola, 8, 16, 32 cells | relative L2 error 1.1e-2, 2.8e-3, 7.0e-4: order 2.00 |
| lid-driven cavity, Re 100, against the solver's own 96-cell solution (no published table: see below) | deviation of the 32 and 64 cell solutions 0.011 and 0.0023 of the lid speed (ratio 4.9); the vortex is there |
| wall-mounted cube in a boundary layer, 6, 9, 12 cells to its side | stagnation Cp against the dynamic pressure at its height 0.98, 0.92, 0.97; mean windward Cp 0.55, 0.56, 0.52; roof -0.43, -0.47, -0.47; sides -0.38, -0.44, -0.43; leeward -0.29, -0.28, -0.27; a bubble behind it (mean u down to -1.3, -1.7, -2.0 m/s at 5 m/s); side asymmetry at most 0.009; mass flux out / in 1.001 |
| the same field for 5 and 20 m/s | identical lattice fields; pressure x16.000, speed x4.000; two runs bit-identical; zero wind: zero flow |
| stability | z0 0.03, 0.3 and 1 m: finished, largest lattice speed 0.09 to 0.104 |
| voxeliser | a closed box of triangles is solid inside at 0, 30, 45 and 90 degrees (volume 1.2 to 1.24 times the true one: the shell takes every cell a surface touches); a box with a wall missing is detected as a leak (1,824 cells) |
| a gable house of triangles, wind from the west and from the south | west wall +0.44 and south wall +0.52, the opposite and side walls and both roof planes negative; the pattern turns with the wind |

The cavity has no published benchmark in it on purpose: the reference values of Ghia, Ghia and Shin (1982) could not be read from a source here, and numbers quoted from memory are not a benchmark. The check compares the 32 and 64 cell solutions with the solver's own 96 cell one and asks that the error falls with the grid and that the primary vortex is there; it says so in its notes. Poiseuille flow, whose answer is analytic, is the independent test of the wall and force terms. The numbers above are assertions in `tests/gate/checks/check_building_wind_solver.mjs`.

`check_building_wind.mjs` (browser, low resolution): off by default and the default draw calls; a run from the pane's own Run button in a worker; progress, legend with units, Cp skin, streamlines, tracers; windward facade
positive and highest, leeward and roof negative, windows on both sides; a second direction turns the pattern; the same inputs give identical numbers; doubling the speed multiplies the pressures by 4 with no new run;
zero wind; the probe by a real click; SPARQL on the analysis store returns the numbers the pane shows (facades, windows, parameters with units, the equations, the strongest garden wind, overrides); the tools;
the air model unchanged unless asked; reduced motion; reset back to the default draw calls; Spanish and German; a phone; memory, step time and run time bounds; no page errors.

**Limits.** The effective Reynolds number is far below real wind, the wake and the suction on the roof and the leeward side are therefore only as good as a laminar-turbulent compromise at 0.4 to 0.8 m cells; the
walls are a staircase (volume grown by up to a cell on each side); the weather's speed is a mean, there are no gusts; one direction needs one run; no thermal buoyancy, no rain, no snow drift; the house is closed
(open windows are not in the flow); nothing is calibrated to a measurement of this house; typical values (roughness, drag, leaf area) are assumptions.

## Air: CO2 and wind (`air.js`, `i18n/air.js`)

SIMULATED, a simple multi-zone model, not a measurement and not a flow simulation. It needs `air` in the services data (2026-12-04); on older data the module does nothing and `app.air` is absent, so the kitchen stays with `gas-live.js`.
It runs on the page clock (event `time`, at most a few times a second) and when an opening, a person, the hood, the ventilation unit or the weather changes. Nothing is computed per frame.

- **CO2.** One well-mixed room per zone (7): `V dC/dt = 1e6 G + sum over the flows into the room Q (C_source - C)`, with `C` in ppm, `G` in m3/h of CO2 and `Q` in m3/h. The step is exact (a matrix exponential with constant flows), so a clock that jumps hours is as stable as a small step. Outdoors is 450 ppm, the value of the data.
- **Sources.** People: 0.018 m3/h each (18 litres per hour at rest) times the state variable `room-occupancy` of the room (nobody by default; the data's `occupancy.default` is used only when the page has no such variable). The gas hob: the kitchen's term comes from `app.gas.co2Source()` (`gas-live.js`), which no longer writes `room-co2` while `air.js` runs but keeps the humidity, the LEL and the warnings. The wood stove is closed and room-sealed: with its door closed, or out, no CO2 enters the room. `rule-stove-flue-spillage` is evaluated (cold flue in the first 10 minutes of a fire, or the room pulled below the hot draught by an extract device without make-up air) and the page warns when it holds. The stove's glass door (the node `stove-door`, states `closed` and `open`, the variable `state-stove-door`; a click on it, or the inspector, toggles it) changes that: with the stove lit and the door open the stove's room gets the CO2 of the fire at rated output times a share, all read from `air.stove.doorSpill` (data 2026-12-04): about 1.55 m3/h at 6 kW, times 0.02, or times 0.10 while the spillage rule holds. The figures are typical values and assumptions, not measurements. That is 0.031 m3/h (480 ppm per hour in the living room before ventilation) and 0.155 m3/h. In 4 hours with nothing open the living room goes from 450 to about 1,170 ppm and the kit's LED from green to amber. The hood cannot raise the share: its make-up air flap opens with it and the net extract is zero. The source is listed under the room in the Air block and in `get_air`.
- **Fixed air changes.** Infiltration 0.1 per hour and the ventilation unit 0.5 per hour while it runs: outdoor air in, the same out. The kitchen uses the numbers of `gas-live.js` (the extract point's 60 m3/h plus 0.2 per hour, plus the hood's flow), so its CO2 is what it was before; the data's 0.6 per hour for the kitchen is lower.
- **Openings (14).** Free area of the state (closed, tilted, open, the roof window's own states), `Cd` 0.6 (the roof window's areas are effective: 1.0). Pressure across an opening, inside minus outside: `dp = p_room + S z - 0.5 rho Cp U_z^2`, with `U_z = U10 (z / 10)^0.25` (power law, alpha 0.25), `Cp` interpolated linearly from the data's table (facade, roof30) by the angle between where the wind comes from and the opening's outward normal, `S = rho g (Ti - To) / Ti` per metre (rho 1.2, kelvin) and `z` the height above the ground floor. Flow into the room `Q = Cd A sqrt(2 / rho) * sign(dp) sqrt|dp|` (smoothed below 5 mPa).
- **Network.** The 7 room pressures are solved (damped Newton, a few steps) so that the flows into each room add to zero: the exterior openings, the connections of `air.connections` (an interior door by its state, open area or the 10 mm undercut; an open boundary is always open), and one leakage path per room to the outside that passes the data's infiltration at 4 Pa (its Cp is the mean of the four facades for this wind, no stack term: it is the reference, and the fixed infiltration is not counted twice). A closed house has no net flow.
- **Single-sided.** When the open openings of a group of connected rooms are all on one facade, the network gives little, so each gets the usual exchange, the same volume in and out: `Q = sqrt(Qw^2 + Qs^2)`, `Qw = 0.025 A U10` (BS 5925), `Qs = Cd (A / 3) sqrt(g H |Ti - To| / Ti)`. With two facades (cross ventilation) the network alone is used. The difference between a windward and a leeward single window comes only from the network (the leakage), so it is small.
- **What is ignored.** Turbulent mixing across a large open boundary (a source stays in its room unless a flow carries it away), buoyancy between rooms of different temperature, wind shadow of trees and neighbours, the CO2 in the ducts, the stove's combustion air (it comes from outside). `room-air-change-rate` stays with `thermal.js` (its own window flows); `app.air.state()` has the air model's value.
- **Typical, not measured.** The pressure coefficients, `Cd`, the leakage reference pressure, 18 litres per hour and the single-sided constants are textbook values.
- **Where.** The Air block is at the bottom of the Thermal panel: per room the CO2 with a small bar and the level word of the state variable, the air changes per hour, one line for the wind and one for the openings that are open (a click on a room selects it). `app.air = { active, state(), flows(), wind(), step(dtSeconds), reset(), setOccupancy(room, n), formulas() }`, event `air`; the tools `get_air` and `run_air`; a reset hook in the simulation scope.

- **Worked example.** The bathroom's window EG-Fenster-2 (azimuth 310, centre 1.7 m, open: 2.03 m2), wind 4 m/s from 310 degrees, outdoors 20 C like indoors, the bathroom door closed. Wind at the window 4 x 0.17^0.25 = 2.57 m/s, Cp 0.6, so the wind pressure is 0.5 x 1.2 x 0.6 x 2.57^2 = 2.4 Pa. Single-sided exchange `Qw = 0.025 x 2.03 x 4` = 0.203 m3/s = 731 m3/h in and out; the leakage network adds a net inflow of 29 m3/h. With the ventilation unit's and the infiltration's 18.8 m3/h the room (31.3 m3) is at 24.9 air changes per hour. At 0 C outdoors the stack term (1.4 Pa at this height, `Qs` = 1,310 m3/h) raises the exchange to 1,500 m3/h (49 air changes per hour). With the window tilted (0.334 m2) and 20 C: 120 m3/h exchange, 5.4 per hour.

## Acoustics (`acoustics.js`, `i18n/acoustics.js`)

SIMULATED, textbook formulas with typical values, not a measurement and not a sound simulation. It needs `acoustics` in the services data (2026-12-04); otherwise `app.acoustics` is absent.

- **Reverberation.** Sabine, `T = 0.161 V / A`, `A = sum(S alpha) + furniture`, at 500 Hz and 1 kHz, from the surfaces and alphas of the data (typical: plaster 0.02, plasterboard 0.06, tiles 0.01, parquet 0.07, glass 0.04, door leaves 0.06 at 500 Hz). The open boundaries between rooms are surfaces with alpha 1 in the data, so the design values contain them; an interior door that is open adds its open area as absorption 1 to both rooms. With all doors closed the result equals the data's design values within 0.02 s (`check_building_acoustics.mjs`). Words (typical for living rooms, at 500 Hz): dry below 0.4 s, normal up to 0.8 s, echoing above.
- **Level.** A source is on when its device is on in the page (television `on`, the hood fan running on a stage, the ventilation unit, the heat pump unit and the pool pump `on`); the washing machine has no state in the data, so it is a choice in the block or `app.acoustics.setMode`. In the source room only the reverberant field is used (the direct field is ignored): `Lp = Lw + 10 log10(4 / A)`, A the mean of the two bands. Into a neighbouring room through each separating element: `L2 = L1 - R + 10 log10(S / A2)`, summed as energy over the elements and the sources. `R` is the element's `Rw` (mass law, typical; a door 27 dB closed and 5 dB open, by its state; an open boundary of `air.connections` is an opening, R = 0). One more step goes through the neighbour into the rooms next to it, not back. A room with no source on and none next door has no level (`null`).
- **What is ignored.** Flanking transmission, frequency dependence beyond the two bands, the direct field, structure-borne sound, outdoor sound into the rooms (the data has no facade Rw): an outdoor source (heat pump unit, pool pump) gets a free-field level at the nearest corner of the house, `Lp = Lw - 8 - 20 log10 r`.
- **Where.** The Acoustics block is next to the Air block in the Thermal panel: per room the reverberation time with its word and the level in dB(A) with the sources that make it (a click selects the room). `app.acoustics = { rooms(), between(roomA, roomB), sources(), setMode(id, mode), formulas() }`, event `acoustics`; the tools `get_acoustics` and `get_sound_between`.

### The Acoustics and Gases sections (`acoustics-ui.js`, `air-ui.js`)

Two `details.sec` sections of the Services panel, like the swimming pool: no rail entry, closed at the start, drawn only while open (on the models' events `acoustics`, `air`, `gas`; no timers). Both say simulated. They read `app.acoustics`, `app.air` and `app.gas`; the blocks in the Thermal panel stay. Open them from the section, the Simulate menu or the palette (`sim.acoustics`, `sim.gases`; `app.acousticsUi.open()`, `app.airUi.open()`).

- **Acoustics.** Per room T500 with its word and the level in dB(A) with the sources that make it, what makes noise now, the open doors and their added absorption, the choice of the sources that have no state in the data, and a switch that tints the room floors by level (a display scale from 30 to 70 dB(A), not a limit; grey is no level). A click on a row selects and frames the room.
- **Gases.** Per room CO2 in ppm with the level word and the air changes, the legend and thresholds of the state variable `room-co2` (800 and 1400 ppm in the data), a switch that colours the rooms by it (`statevars.colourBy`), the CO2 sources now, the ventilation unit and hood, the wind, what is open to the outside, the reset (`app.air.reset()`), and the propane service from `app.gas` (burners lit, heat input, cylinders, solenoid valve, detector, leak). The data has no gas meter. `air.js` keeps no history, so there is no sparkline.

## Vision modes (`vision.js`, `vision-modes.js`, `vision-results.js`, `vision-sources.js`, `vision-extras.js`, `vision-ui.js`, `vision-boot.js`, `i18n/vision.js`)

The whole house repainted by one physical quantity, in false colour, with a small HUD: Normal, Thermal, Noise, Air (CO2), and Wind and Structure while a result of those panes exists. The idea is the goggles of a stealth game; nothing else is taken from any game.
`B` cycles the modes (also in first person and in flight), the chip in the top bar and the View menu choose one, every mode is a command (`vision.thermal`, ...) and the WebMCP tools are `set_vision_mode` and `get_vision_mode`.
The HUD (mode switch, honesty tag, layers, legend, probe, scanlines) is over the 3D view, also on a phone. A click reads the value of what is under the pointer; in a vision mode it does not select (the pickable proxies stand where the storeys are not drawn).

| Mode | What the colour is | Kind |
| --- | --- | --- |
| Thermal | the temperature of every surface from the thermal model: the same numbers and warm devices as the thermal camera; room air and surface temperatures, the outside face by the weather, the pool water; the cellar has no value (it is not in the thermal model). The colours are an inferno-like ramp (dark is cold, pale yellow is hot; the lowest 35 % of the range uses the dark 15 % of it, so the warm inside faces get a wide stretch of the colours); the palette button also offers iron and grey. The range is automatic by default: the 2nd to 98th percentile of the surfaces shown (the sky left out; warm devices count, so they do not set the top), whole degrees, at least 6 K, so the walls, windows, roof and the ground do not end up in one colour. The legend names the range and the unit; the range button locks it where it is, and a second button fixes it at -10 to 30 °C so days can be compared | ESTIMATED |
| Noise | the level in dB(A) that `acoustics.js` gives each room, in a viridis ramp (dark purple is quiet, yellow is loud), which keeps its order for readers with colour vision deficiencies. The range is automatic by default (the 2nd to 98th percentile of the levels shown, whole dB, at least 15 dB), because every room of this house sits within a few dB and the fixed 20 to 80 makes it one green; the legend's second button fixes 20 to 80. The legend names the range and dB(A). Sources that are on are marked, with rings whose radius and brightness follow the level of the room. The rings are a picture of the model's result and not a sound simulation: the model says which rooms a source reaches and through which opening, a ring is drawn in the source's room from the source and in a neighbour that is reached through an open door or an open boundary from that opening, the walls stop it; outdoors it spreads on the ground and not over the house. They move only while a source is on and motion is allowed | SIMULATED |
| Air | the CO2 in ppm of each room (`air.js`), 400 to 2000, banded and labelled by the levels of the data's state variable `room-co2`; marks for persons, the gas hob and the stove with its door open | SIMULATED |
| Wind | the mean pressure coefficient Cp of the outside face of each element from the wind run (`app.wind`, the Wind pane), in the pane's own RdBu map and range (`wind-colors.js`, `CP_RANGE` of `wind-view.js`): blue is suction, red is pressure. The pane draws small pieces of the surface; here a facade wall is one colour, the mean over its outside face (`evaluation().elements`). Inside faces, rooms and the ground are "not evaluated". Available only while a wind result exists; resetting the wind takes the mode away | SIMULATED |
| Structure | the utilisation (stress over characteristic strength) of the last structural run (`app.fea`), in the cividis-like map of the structure view (`SEQ` of `fea-view.js`), as a percentage on a range from 0 to the largest value rounded up to 5 %. The load set is the one the 3D result view shows, else the characteristic one. Members and slabs carry a value, also the roof timbers and the pieces of the cellar; windows, doors and the masonry walls (line supports in the model) are "not idealised". An indicator, not a code check. Available only after a run | SIMULATED |

The chip of Wind and Structure is disabled with a hint ("run the wind simulation first") until the result exists. What the legend says for a surface that has no value is its last row: a swatch of the neutral grey and "not modelled" ("not evaluated", "not idealised" in Wind and Structure).

**Layers.** In a vision mode the walls, roofs, ceilings and outsides are ghosted (faint sheets and rim lines), floors, devices and what stands in a room are solid, and each room is a faint glow of its colour, so the inside shows from outside in the orbit view.
**The cellar layer.** The cellar is one room under the whole footprint with its columns, beams and the outside stairwell (see "The cellar"). `basement.js` draws its structure as meshes of its own and only when it can be seen, so the vision modes draw it themselves (`vision-extras.js`): the boxes of `basement.elements()` (walls, slabs, 7 columns, 5 beams, the stairwell's walls and kerbs) and the 14 treads as one mesh with a value per box, the guard, handrails and pipe stubs with the geometry of `basement.js`, and the room's volume and outline. The door and the reservoir set (tank, pump, vessel, valves) are things of the batches and are painted like every device. The cellar is in none of the thermal, CO2 and acoustics models: in those modes the room, its structure and its devices are the "not modelled" grey, never an assumed reading (the 12 °C of the data is a typical value, not a model; no device there has a sound power or a temperature of its own in the data). The Structure mode does give the pieces of the cellar a value (`elementValue(id)`).
The storeys (cellar, ground, attic) are pulled apart in orbit (the Explode toggle, `setExplode(0..1)`), and one storey can be shown on its own (the chips, `setStorey`). The section cut applies to the vision picture, tested on the model as it is; X-ray makes the shell fainter. First person and flight use the same picture (the storeys stay together there).

**How it is drawn (cost).** No second copy of the scene. `thermalcam.js` already gives each vertex of the batches a texel (the thermal surface of its element and face, the room, the device) and `kit()` exports the table with what each texel is. A mode only says what value a texel has; a float texture holds the values, a 256 entry ramp the colours. Palettes are written in sRGB and the pass shaders write them without conversion, so the pixel on screen is the legend's colour (the legend and `colourFor` snap to the same 256 entries; the check reads one floor pixel and compares). Two passes with `scene.overrideMaterial` draw the batches again (opaque solids, then the ghosts added), a third draws the room glows, the rings and the pool water. The scenery, land and labels are hidden for the passes and put back. The texture, the materials and the per-vertex storey attribute (4 bytes a vertex) are made on the first use of a mode; in Normal nothing runs and the draw calls are those of the default view. A vision frame draws the house twice plus a few meshes of its own: 156 calls (Thermal), 164 (Noise) and 155 (Air) and 350,000 triangles. With the view still a frame takes 2.5 ms against 2.1 ms in Normal (the median of 30 frames with the GPU finished, measured 2026-12-08; `app.vision.info().cost`), and a frame that recolours the house after a model changed 31 ms in Thermal (most of it the thermal model's own refresh), 18 in Noise and 4 in Air; the check asserts at most 3 times the normal frame, twice the draw-call budget and 100 ms. In Normal the default view is as before. The warm-device marks of Thermal read the temperatures the mode just filled, not a second refresh of the model. A part with no thermal surface (rafters, purlins, beams) gets a texel of its own in a vertex attribute of the mode (`aVid`; the thermal camera keeps `aTid`), up to 1024 more texels; every mode without an `elementValue` sees the value and class of the texel it had. It changes when a model's event says so (`time`, `state`, `acoustics`, `air`, ...) and draws only then; the fade, the storeys moving and the rings are the only things that animate. The probe draws one pixel of an ID pass.

**Add a mode.** One object to `app.vision.registerMode(def)` (`vision-results.js` does only that for Wind and Structure; `vision-sources.js` says whether their results exist, for the stand-in and for the modes):

```js
app.vision.registerMode({
  id: 'wind', label: () => t('Wind'), tag: 'simulated',          // tag: simulated | estimated | typical, shown on the HUD
  unit: () => 'Pa',
  available: () => true,                                           // or a reason string: the mode is then disabled with that text
  events: ['air', 'weather'],                                      // app events that make the values stale (only while the mode is on)
  valueOf(meta, i) { return number | null },                       // the value of a texel; null is "no data" (grey)
  range: { auto: false, fixed: [-30, 30] },                        // or { auto: true, minSpan: 6, skip: meta => ... }
  stops: [[r, g, b] x 8] /* or */ ramp: x => [r, g, b],            // x in 0..1, colours 0..255
  format: (v, tick) => text, ticks: rg => [{ v, text }], bands: () => [{ from, to, color, text }],   // optional
  describe: (meta, value) => ({ what, room }),                    // what the probe says the value belongs to
  rooms: () => [{ id, name, value, text }],                        // per-room values for get_vision_mode
  roomValue: guid => number | null,                                // the glow of a room volume (also the cellar's id)
  pins: () => [{ id, kind: 'source' | 'device' | 'person', pos: [x, y, z], text }],   // marks
  emitters: () => [{ id, kind: 'source', pos, text, rings: [{ room: guid | null, from: [x, y], level, rmax }] }],   // sources with rings
  prepare: kit => {}, note: () => text,
  // optional, for a mode that reads a result: only while it exists, and a module of its own
  title: () => text,                                               // the legend's title (default: label); noData: () => text, the legend's "not modelled" row
  availabilityEvents: ['wind'],                                    // app events after which `available` may have changed (the chip follows; a mode that stops being available switches off)
  load: async () => {},                                            // imported before the first use (wind-view.js, fea-view.js)
  classOf: (meta, base) => [alpha, rim],                           // make the faces that carry a value stronger (base is the default class of the texel)
  elementValue: guid => number | null,                             // a value for an element that has no thermal surface (a rafter, a beam: vision.js gives it a texel of its own) and for the cellar's pieces
  range: { auto: true, minSpan: 15, preset: [20, 80] },            // preset: the legend's second button fixes the range there
});
```

`meta` says what a texel is: `{ kind: 'surface', face: 'in' | 'out', s: <thermal surface>, room, element }`, `{ kind: 'room', room }`, `{ kind: 'thing', thing }`, `{ kind: 'outdoor' }`, `{ kind: 'ground' }`, `{ kind: 'other' }` (`i` is its index).
For a quantity per opening or per facade, read `meta.s` (kind, boundary, normal) and `meta.element`. The mode's strings go through `t()` with es and de in a pack; a mode registered after load gets its command `vision.<id>` by itself.
`app.vision = { modes(), mode(), setMode(id), cycle(dir), active(), legend(), values(), storeys(), storey(), setStorey(i | 'all'), explode(), setExplode(v), lockRange(on, [lo, hi]), fx(), setFx({ scan }), probeAt(x, y), colourFor(value), info(), registerMode(def), dirty(), onFrame(fn) }`, event `vision` `{ type, mode, storey, explode }`.
The scanlines and vignette are CSS, on by default, switched in Settings (Vision) and off when the system asks for less motion.

## Systems file

Fetched once from `SYSTEMS_JSON` (R2; a 404 is normal until it is uploaded). If it has `openings`, the hinge, closed
direction, `opens` sign, `maxAngle` and default `state` of a door or window come from there; if it has `site`, the sun uses it.
`SYSTEMS_RETE` is the same data as a graph, together with the house. The engine loads it for SPARQL and falls back to the
house-only file if it is not there; `app.graphSource` says which one it got.

## The services layer (a designed example, not part of the IFC)

Everything is drawn from the JSON (a few hundred nodes and runs; the counts are in the data and the checks read them): nodes, runs, groups, `feeds`, `controls`, `states`, `scenarios`, `thermal`.

**Parts.** `fixtures.js` builds each node type from boxes, cylinders, spheres and tori, at its size (`size` is
`[width, depth, height]`; depth runs along `dir`). A fixture's static geometry is merged into one mesh per material, so it
costs 1 to 4 draw calls; levers (breakers, valves), lamps and LEDs are separate small meshes. A fixture also carries an
invisible box so thin plates are easy to click and aim at. Two to three meshes per node. Draw calls at 1400 x 860 with everything default (house, the
services layers the page opens with, the scenery and shadows, the weather look, the shell): see "Draw calls" above; `get_performance` reports today's. Nothing renders unless something
changed.

**Placement.** `p` is a wall plate's point or a body's centre. `systems.js` ray-casts against the walls and slabs and
puts each plate with its back on the wall face, each ceiling fixture on the ceiling (tilted on the sloped roof), and
sets a body's back against the wall when it stands off by less than 30 cm. Some fixtures move more than 5 cm that way (the
bathroom's installation wall, see below); the pipes that end at them get a short stub so they still reach. Outdoor units
keep their stand-off.

**Runs.** One tube per run along its `path` at the run's diameter. Cables are drawn at least 1.5 cm thick (1.25 times their
true diameter, never under 15 mm) so they read; pipes and ducts are true size. Cold and hot water have their own colours.
Underfloor loops are drawn as a serpentine at the loop's `spacingM` inside its rectangle, just above the slab.

**What is live.** A thing is live when it is enabled and every thing that feeds it is live. Only these types switch things off:
grid connection, RCD, breaker, valve, heat pump (both units), water heater, floor loop, ventilation unit, router, network
switch, access point (state `off` or `closed`). A light, switch, hood or A/C that is `off` is idle, not dead. Not-live parts are
grey with a small red marker; lamps go dark; the info panel says why (`no power: breaker C3 is off`). A run is live when
both ends are. The scenario's `affected` list is exactly the things downstream of its `off` nodes (this is checked against the
JSON and the SPARQL answer).

**Switches.** A switch turns the lights it `controls` on or off and the other switch of a two-way pair follows. In walk mode E on a
switch does the same. Each room has one real point light, placed at the weighted centre of the fixtures that are on and
scaled by their share of the room's installed power; everything else glows by emission.

**X-ray** makes walls, slabs and the roof (and the room floors) translucent. **Isolate** fades the other systems and almost all
of the house. Selecting a thing inside a room turns x-ray on.

**Trace to source** follows `feeds` upstream (shortest path) to the system's source and highlights the path and the runs between
its steps. **Scenarios**: apply, highlight, list by room, show the SPARQL, run it on the graph and compare.

## The thermal model (`thermal.js`)

One temperature node per room (7), backward Euler, 10 minute steps, the day repeated until it closes (the result is a periodic day,
usually 5 to 50 repeats). 

```
C_i dT_i/dt = sum_j H_ij (T_j - T_i)                       rooms next to each other; open-plan boundaries: H = 0.34 * 216 * A
            + (H_out,i + H_vent,i) (T_out - T_i)           U*A of outside walls, roof, doors, windows; unheated: half
            + H_gnd,i (T_gnd - T_i)                        U*A of floors on the ground; T_gnd = 10.5 + 0.3 (T_mean - 10.5)
            + Q_int,i + Q_sol,i + Q_heat,i
H_vent = 0.34 * V * n   n = effective rate (heat recovery) if the ventilation unit is live, else the plain rate;
                        open window 180 m3/h, tilted 40, open outside door 300, open inner door 200 m3/h of exchange
Q_sol  = windows: I * A * (1 - frame) * g * (sunlit fraction of the beam)
         opaque:  U * A * (alpha * I - 0.9 * 63 W/m2 * cos(tilt)) / 25      (sol-air, with sky radiation)
Q_heat = Q_loops * clamp((T_set - T) / 1.5 K, 0, 1)         only if heat pump, thermostat and loop are live
```

Sun: Kasten-Young air mass, Meinel direct normal `1353 * (1 + 0.033 cos(...)) * 0.7^(AM^0.678)` (893 W/m2 at solar noon on
21 June, 627 on 21 December), diffuse from the ASHRAE monthly ratio, ground reflectance 0.2, isotropic sky. Clearness `k`: beam
`* k^2`, diffuse `k * clear + (1 - k) * 0.2 * clear global`. Shading: 9 rays per window from the glass plane toward the sun
against the walls and slabs (eaves, reveals, the building itself); cached per date, site and north. Outdoor
temperature is a cosine between the minimum (03:00) and the maximum (15:00), typical values per month for Karlsruhe typed
in by hand: a typical-day approximation, not weather data. Optional blinds close above 200 W/m2 on a window (off by default).

It is fine for comparing orientations and what-ifs, not a certified calculation. Rooms are single nodes, the sky is clear,
insulation and g-values are assumed (see `thermal.assumptions`), no shading by people.

What a real house does in summer is in the model, as three options in the Thermal panel (on by default, switch them off for
the plain model):
- **summer bypass**: the ventilation unit stops recovering heat (the full air change rate instead of the effective one)
  while the room is above its set point, the outdoor air is cooler than the room and at least 10 C (in winter nothing changes);
- **night ventilation**: 2 extra air changes per hour while the sun is down, the room is above 23 C, the outdoor air is
  more than 1 K cooler and at least 10 C;
- **external blinds**: a sunlit window lets 20 % of its gain through while its room is above 24 C (fully closed from 25 C).
The rule uses the room temperature at the end of the previous 10 minute step. With windows shut on a clear 21 June the rooms
peak at 24 to 28 C (about 26 C); with the three options off the old result comes back (32 to 39 C: nothing removes the heat).
December is the same with them on or off. `run_thermal_day` takes `summerBypass`, `nightVentilation` and `blinds` (default true).
The trees of the scenery shade the windows only with "Trees shade the house" on (default off).

## Draw calls: batches, proxies, offsets

The house and the services are made of hundreds of small elements. Each keeps an **invisible proxy** mesh in the scene (material
`app.PROXY`: not drawn, still ray cast): picking, bounding boxes, the walk collision, the thermal shading and the placement
of fixtures all use the proxies. What is *drawn* comes from `batch.js`: parts that share a texture, side, shadow flags,
environment and polygon offset are one merged geometry (a "batch"), two meshes per batch (opaque and see-through). Colour,
roughness, metalness, emissive and alpha are per-vertex data (`color`, `aMat`, `aEm`); a small patch in the standard material
reads them. So:
- **highlight, dimming, x-ray, live/dead, glow** are writes into the vertex range of one element (`paint()`, `setStyle`, `setLook`);
  `app.lookOf(mesh)` reads back what is drawn (colour, alpha, emissive);
- **visibility** is the index buffer: before every render `sync()` checks the visibility chain of each element's proxy
  (class, storey, layer, roof toggles all set `.visible` on the proxy or its groups) and rebuilds the index of the batches that
  changed; hidden elements cost nothing and cast no shadow;
- **doors, windows, levers** are dynamic elements: their vertices are written again through the proxy's matrix when they move;
- **picking** ray casts the proxies (an element's `userData.alpha` follows `paint()`, so dimmed context is not picked);
  the merged meshes themselves are not ray cast;
- **"by class"** is a second set of batches, built the first time it is used.
The calls of the default view and of each part are in "Draw calls" above (`DRAW_CALL_BUDGET`). They were 190 for the house alone before the batches existed.

**Z-fighting.** Faces of different elements in one plane would flicker. The element with the lower polygon offset wins:
frames -1, bars, handles and sashes -2, glass +1 (moving) or +2 (fixed), walls and members 0, beams -1, roof slabs -2, floor
slabs +3, the lawn plate +4, room floor decals -3 (and 1.5 cm short of each wall); services: the material groups of one fixture
run through 0 to 3 starting at an offset per node type (`TYPE_RANK` in `fixtures.js`: a dishwasher against a sink, a bonding bar on the panel), runs 4, 5, 6, 8 or 9 from a greedy
colouring of the runs that lie along each other (a bundle of cables into one junction; `systems.js`), unknown node types 7; fixtures on a wall stand 1 mm off it. `await app.findCoplanar()` lists
the pairs of visible faces that share a plane (within 1.2 mm, facing the same way or double-sided, overlapping by more than 5 cm2)
and says which have a rule; `check_building.mjs` fails on any without one. The camera planes are tight: the near plane follows
the distance to the house (0.1 to 2 m, 0.08 m in walk mode), the far plane is 1100 m (450 m in walk mode), and the sky is drawn at
infinity (`gl_Position.xyww`) so it does not set it. A logarithmic depth buffer was not needed.

## Quality, shadows, lights

Three levels, chosen from the device (small screen, few cores or little memory) and switchable (`set_quality`, the Look panel,
`?quality=low|medium|high`): **low** pixel ratio 1, no shadows, little scenery, still; **medium** 1.5, 1024 px shadows, scenery at
24 frames/s; **high** 2, 2048 px, full scenery. A device that keeps missing 20 fps steps down one level (not under WebDriver).
The shadow map is redrawn only when the sun moves, a door or window moves or something in the house is shown or hidden
(`autoUpdate` is off) and its camera is fitted to the house each time. Lights are never added or removed (intensity 0 instead),
so the shader programs stay the same through day, night, lights and layers.

## Problem marks (`marks.js`)

The red X over a device without supply, the amber pause over one that rests and the "!" over what lost its support are sprites drawn over
everything, so they show through walls. Display has a switch, **Problem marks only in sight** (`set_display marksight=on`, `app.marks.set({ sightOnly })`,
off by default): a mark then shows only where its thing can be seen, and one behind a wall, a floor or the roof is hidden. The marks test depth
while it is on; a mark sits on or in a wall, so its depth is pulled 12 cm toward the camera (the picture does not move). With x-ray on every
mark shows. The red tint of the cables a scenario affects is not a mark and is not changed by the switch.

## The tour (`tour.js`)

About > Take the tour, the command `tour.start` and the WebMCP tools `start_tour` and `get_tour` start a guided tour of the basics: house and orbit, the evening sun,
x-ray, RCD 1 tripped, a ready SPARQL query with its answer in 3D, simulated rain, first person in the living room (Wohnen), and where to find things. It never starts by itself.
`tour.js` is imported on first use (`actions.js` puts a stub on `app.tour` that does the import); `app.tour = { start(), stop(), next(), prev(), goTo(i), state() }`,
`state()` is `{ active, step (0-based, -1 when not active), steps, id }`, event `tour`. A step the page cannot do (no services layer, no weather, no `Wohnen`) is left out.

A step is the whole state it needs (its `scene`), not a change on the step before, so going back and going on are one operation; what a step does not name is what the page was at the
start. Each step glides the orbit camera (about 2 s, `animateCam`, a jump with `prefers-reduced-motion`), sets its state through the same objects the tools use, and puts a soft ring
(`#tourRings`, `--accent`) round the control that is its subject. Side panels and bottom tabs are opened only above 900 px; below that they are sheets over the 3D view. The card
(`#tourCard`) sits at the top left of the stage, away from the middle, and at the bottom above the rail at 640 px and under. Keys: Right or Enter next, Left back, Esc closes (in first person the
walker keeps the arrows and Enter; Esc and the buttons still work).

Closing (Close, Esc, Finish) does not call `reset`: that would also undo what the person had set before. `start()` keeps a snapshot of what the tour touches (the sun, every state, x-ray,
isolate, the layers, the scenario, the weather what-if, the selection, the console text, the panels, the camera and the mode) and `stop()` puts each back, then glides the camera home. Not
restored: a query result the person had on screen before the tour (the tour's own answer replaces it and is cleared). `check_building_tour.mjs` checks all of it. The texts are in `i18n/tour.js`.

## Phones

A phone (`app.isPhone()`: a touch device whose screen is under 600 px on its short side) starts at **low**. Low on a dense screen with 6 cores
or more draws at 1.5 device pixels, not 1 (at 1 it is blocky on a 2.6x screen); a phone that then keeps missing 20 fps goes back to 1. The
first time, `small-screen.js` shows a note that the page works there and a desktop shows more of it (closed once, it stays closed:
`localStorage` `fzk.phoneNote`). `frameAll` steps the camera back on a portrait screen so the house fits the width. Without WebGL the loading
line says so in words. When the browser gives a lost WebGL context back, the page draws once more (it draws only when something changed).

What made the page slow there, measured 2026-12-04 in Chromium's phone emulation (412 x 915 at 2.625, touch, CPU slowed 4x; the GPU of the
workstation, so these are the CPU's share of a frame, not a phone's frame rate):

| What | Before | After |
|---|---|---|
| Frames drawn in 5 s with nobody touching the page, at low | about 190 | 0 |
| A one-finger drag, 90th percentile of the frame interval | 67 to 83 ms | 33 ms |
| `scene.updateMatrixWorld()` | 6.5 ms | 1.6 ms |
| GPU geometries | 2,154 | 598 |

- **Still means still.** At a level whose `fps` is 0 (low) the flag, the weathervane, the weather station's rotor, the pool and the
  flow pulses no longer run their tickers (`scenery.get().still`); the vane and the covers go straight to where they belong. The stove's
  fire and the television keep moving: the person switched them on. A change of level
  emits `scenery` so they start again above low.
- **Matrices.** `Object3D.updateMatrix` is replaced (scene.js) by one that composes only when position, rotation, scale or parent changed. Most
  of the 5,400 objects never move.
- **Proxies off the cameras' layer.** The 2,000 pick proxies (batch.js `asProxy`) are on layer 1, which no camera has, so the renderer steps
  over them and never uploads their geometry. Every `Raycaster` gets the layer (patched in batch.js), so picking, the walker and the thermal
  rays are unchanged. The thermal camera, which draws the house from its proxies, calls `drawProxies(true)` around its pass.
- **No search of the scene per frame.** rooms.js looked `statevarColour` up by name in the whole scene before every frame; it keeps the group now.
- **No ray cast under a drag.** The hover pick ran on every pointer move, also while a finger or a held button was turning the camera.
- **Ray casts skip hidden subtrees.** `Raycaster.intersectObjects` tests every triangle of any mesh whose box the ray meets, hidden or not. About 170 hidden cable and pipe
  proxies have boxes as big as the house, so one cast read 57,000 triangles (1.8 MB of garbage, 5 to 10 ms) and the callers then dropped the hits. `castVisible(raycaster, roots)`
  (batch.js) is the same cast without the hidden subtrees; the tools' `cast`, the walk's aim, the picks of ui.js and viewport.js and the measure tool use it. Measured in the tools
  check: 202 MB to 19 MB of allocations per 100 casts, and the browser's peak in the 4 GB container from 4.1 GB (about half the runs killed) to 2.2 GB.

Not measured on a real phone: the numbers above come from emulation. `preserveDrawingBuffer` (needed by the four-view layout) is still on;
on a phone's GPU it has a cost that this set-up cannot measure.

## Scenery

`scenery.js`: a dithered sky dome (Bayer 8x8 anchored to screen pixels; strength is a setting), the sun disc (about 2.5 degrees
across, at the computed position) and the moon, stars, clouds; a ground disc with dithered grass tones, a stone path to the front
door; trees, bushes, rocks, tufts, flowers and a fence (InstancedMesh, fixed seed, the house, the path and the view from the
doors stay clear); birds and fireflies. Sway, clouds, birds and fireflies run in the shaders. Cost: 17 draw calls with the land, the far landscape and the tree detail (11 without them), 4 materials.
The animation asks for frames at the level's rate, stops when the tab is hidden or the canvas is off screen, and does not run with
`prefers-reduced-motion` or wind 0. Trees and the scenery are not pickable and not solid (the walker stays inside the plot, `app.plot`);
they are hidden in x-ray and isolate. `set_scenery` / the Scenery control: on, dither, wind, trees shade the house.
With the land file of 2026-12-07 the rocks, the fence sections, the bushes (26 plants and 8 shrubs outside the plot), the patches of tufts and flowers, the flag's and the weathervane's spots are read from its `garden` section (`gardenLists()`): the page still draws the layout of its seeded generator first (so the random numbers stay as they were) and then takes the lists, size and turn of every instance from the data; an item that is not in the data is not drawn. The far ring of 130 trees, the sky, the birds and the fireflies stay page scenery (the data's `backdrop` item says so). `app.scenery.instances(name)` returns each instance with its box.

## Land (`land.js`, `land-view.js`, `land-trees.js`, `land-ui.js`, `i18n/land.js`)

Optional (the land file): `app.land = { h(x, y), terrainZ, walkOff(x, y), covers(), coverAt(x, y), soilAt(x, y), soils(), plants(), trees(), plant(id), setYears(n), years(), phenology(species?), phenologyDates(species, source?),
groundColour(kind), conflicts(), set({ roots, soil, contours, covers }), get(), highlight(conflictId), pickAt(clientX, clientY), pickRay(ray), info(), treeLight(mesh, i), crowns() }`, event `land` `{ what: 'years' | 'mode' | 'phenology' | 'select' | 'ui' }`.
`land.js` is data and arithmetic only (the recipe's h, the covers and soils by point, growth, the phenology of the data on the active weather source, the fallback calendar when none is active); it is created in `main.js` before the services
and the scenery. `scenery.js` puts everything on `h` (trees, bushes, rocks, tufts, flowers, the fence, the fireflies) and gives the ground a terrain mesh (`land-view.js`: 0.5 m grid in x -20..32, y -18..30, a 4 m lattice to 200 m, flat
-0.30 beyond, the scenery ground's own material with the covers added in the shader from two small textures). The 8 trees and 26 shrubs of the data are the instances the scenery already draws (same places and shapes): `land-trees.js`
scales them with the years slider, tints their crowns by the phenology (instance colour = the page's colour x stage colour / summer colour) and thins the leaves out in the shader. Roots: translucent cones, plates, the clipped plan and rings
(`land-view.js`, 4 draw calls, only when asked, in x-ray or in a ground cutaway; the ground turns translucent over them). The walker's eye adds `walkOff` outdoors (`walk.js`, 0 on the flat pads). Without the file none of this runs. The page holds the ground at the pad level (-0.30) out to 3.5 m from the footprint (the data's apron is 1.5 m: a correction the data should take over) and `land-view.js` builds the house base: a plinth under the exterior walls down to the pad and a porch slab with a step at each door (top -0.035, where the façade's mat and pots stand); `app.groundZ(x, y)` is the one ground height for everything page-drawn.
The energy model weighs the shade of a crown by `1 - treeLight` and `signals.js` the radio chord by `crowns()[i].w`; both recompute on the `scenery` event the plants emit after growth or a change of foliage.
Check: `tests/gate/checks/check_building_land.mjs`.

### The garden (land data 2026-12-07: `land.js` garden(), `land-ui.js`, `facade.js` items())

The data's `garden` section (CONTRACT.md of the land data) lists every item of the outside that is not a tree: what hangs on the house (shutters per window, flower boxes, render bands, sills, the trellis, the number plate "12", the canopy, the letter box, the hose reel, the cladding, bargeboards, fascia boards, the plinth band),
the terrace (deck with its step, table, chairs, parasol, planters), pots, the bench, the sundial, six garden lamps, the stone path with its ~100 stones, the fence sections, 14 rocks, 8 more shrubs, patches of tufts, the flag and the weathervane. Each item has an id (`shutter:EG-Fenster-3`), a box, a host (the IFC guid of the window, wall or roof slab),
what it stands on and its nearest tree, the pool and buried run. It was captured once from this page (`rete/data/scripts/cad/land/capture_garden.mjs`), and the page now reads it back: **the data decides what exists** (an id that is not in `garden.items` is not drawn: `facade.js` tags every part with its item id
(`Kit.tag`, `Kit.gate`), `scenery.js` takes its lists from the data, `flag.js` and `weathervane.js` their spots, the stones come from the data's polygons) and **the page's code decides how it looks** (the geometry builders, the flag cloth, the vane, the animation) and where an item goes on the house (the facade module still derives the place of a shutter or a
flower box from its window, the deck and the table from the terrace door; the data's box says the same place and `check_building_garden.mjs` compares them within 3 cm). Without a `garden` section (no land file, or the 2026-11-30 one) the page draws its own layout, as before.
Not repeated: the gutters, downpipes, the rain barrel with its diverter and the outdoor lights are things of the services data (`fixtures-gas.js`); the garden section links to them. Selecting: the free-standing and the small items are pickable (an invisible box of the data) and the inspector says what the data says (kind, size, what it stands on, what it is attached to, the nearest tree, the pool,
a buried run), in Spanish and German too; the trim, the stones and the patches are not pickable (a click on a window or the lawn keeps selecting the window or the lawn); every item is reachable by id: `app.land.garden().byId[id]`, the tools `list_garden` and `get_garden_item`.
`app.facade.items()` is the read-only list of what the façade module draws (id, kind, host, face, box, parameters), `app.flag.item()` and `app.weathervane.item()` the same for the two. Check: `tests/gate/checks/check_building_garden.mjs`.

## Trees in detail (`tree-detail.js`, `i18n/trees.js`)

Branches inside the crowns and the leaves that fall (needs the land layer). `app.treeDetail = { set({ branches, litter }), get(), info(), vertices(id), crown(id), litter(id) }`, event `treedetail`; the Display panel's "Branches in the trees" and
"Fallen leaves" (`display.set branches=on|off leaves=on|off`), both on except at quality low. Every deciduous tree and shrub of the data (and, on quality high, the broadleaf trees of the garden within 45 m) gets a branch skeleton generated from its id and the
habit of its species (trunk with the taper of the page's own trunk, 3 to 5 scaffold limbs, two further orders, twigs; every point inside the crown ellipsoid; stems from the base for shrubs), regenerated with the years slider; all of it is 2 draw calls
(limbs that cast shadows, twigs that do not) and sways like the crowns. A crown with branches is not drawn at all when bare (the old 14 % twig look stays for the plants without branches) and its shadow follows the leaf fraction as well. The litter is one
InstancedMesh of leaf decals: a plant's leaves lost so far (its leaf fraction after the peak colour, on the active weather source) lie under it and downwind, in the colour of the day they fell, against the house wall and the fence, a little downhill, not on water; they fade
with temperature-time and are gone by June, are hidden under snow that fell later (the page's snow is a colour of the ground, so a leaf that fell after the snowfall lies on it at the ground's z) and are darker when wet. A few leaves fall through the air only while the
scenery animation runs. Rebuilt on the `land`, `weather` and `time` events only; idle renders nothing. Check: `tests/gate/checks/check_building_trees.mjs`.

## How doors and windows move

The two round gable windows (OG-Fenster-1, -2) open since the 2026-12-03 data (`operation: centre-pivot-round`; before, the data called them fixed and the owner saw that they did not open):
three states, closed, tilted (15 degrees) and open (60), the same `state-window` as every other window, so the context menu, the inspector's buttons, the first-person click, the WebMCP tool
`set_element_state`, the terminal (`set <window> <state>`), reset and the scenarios reach them like any window. The SASH (a ring of radius 0.425 m, the glass, the glazing bars and a small handle on the
room face) turns about the horizontal axis along y through the centre of the opening, at mid-thickness of the gable wall (`pivotAxis`), by `rotationSign` x the state's angle (the top edge goes INTO the
room, the bottom edge out by 0.425 sin(angle)), inside the FIXED RING of the frame (inner radius 0.44 m: 1.5 cm clearance all round). `states.js` `articulateRound()` builds it (the IFC frame mesh of these two
windows has a sash ring that overlaps its frame in radius, so it cannot turn: the fixed ring is redrawn at the data's radii in the element's own geometry, the IFC glass and glazing bars turn with a new sash ring;
`roundwindow.js` has the data as numbers, the two geometries and the API `app.roundWindows`: `angle(guid)`, `angleOf(guid, state)`, `freeArea(guid, state)`, `clearance(guid, degrees)` ...) and the ticker of `states.js` turns it
in 0.8 s (angle linear, kept in `a.cur.r`; `app.openness` gives angle / 60). The façade's collar and cladding start at the opening's own radius (0.50 m), so the sash never reaches them (`facade.js` still treats a
`centre-pivot-round` window as round: a collar, no shutters, no sill). The thermal model takes the data's `freeAreaByState` (0, 0.012, 0.17 m2) like the roof window's (area x 0.25 m/s x 3600); the signal ray casts see an
open round window as a hole (`signals.js` openFactor). `check_building_roofwindow.mjs` section 13 tests all of it. The roof window has its own module (`roofwindow.js`): every one of its states is one item of its
context menu away, by the drive where the drive can (not to or from wide and cleaning, not without power, except the vent flap's lever) and by hand otherwise.

Each door/window mesh is split into connected components. A window keeps its outer frame (and mullion) and each casement
hangs on its own hinge at the outer side (`tilted` turns it about its bottom edge, 13 degrees). A casement is the pane, a sash
ring around it and a handle: the GLB has no separate sash, so the ring (4 thin boxes) and the handle are built in code; the
hinge comes from `openings[].leaves` where the data has it (`hingeSource: 'data'`), else from the geometry. A door keeps a frame
if it has one; the leaf with its handle swings about the hinge of the data (`openings[].hinge`, `closed`, `opens`; all five doors have
it) or, without the data, about the end opposite its handle. **Sliding** doors (`operation: "sliding"`, `slide`, `travel`; without the
data: two or more wide thin panels in a door wider than 1.5 m): the panel at the start end of the slide moves along `slide` by `travel`
on a track 3 mm off the others, no rotation; the other panels, their bars and the frame stay. The terrace door has three panels: the
first slides 0.67 m in front of the second, the other two are fixed; the open door has a clear width of about 0.6 m.

## Collision

2D obstacles per storey: walls (cut at door openings), doors (while not open; for a sliding door every panel, the moving one where it stands), the edge of the plot, railings, the stair (a circle). Windows
stay part of the wall. Circle of 0.25 m, 4 cm steps, slide along walls. Upper floor: a ray down must hit the slab and a
ray up must leave 1.75 m under the roof. The stair is walkable geometry (below); the old trigger, E nearby or walking into it playing a scripted climb (onto the stair, its turns,
off to the exit, each leg eased so the camera never jumps), is the setting "Stairs: climb automatically" and is off by default.

### The stairs (walk.js, stair-walk.js)

The stair is taken the way a first person game does it: walk onto it with W A S D or the stick, the eye follows the tread under the feet, stop and you stay, turn round and walk and you go down. Nothing takes the camera and nothing turns the body (the check steers the view with the yaw the way a hand does; on the spiral you turn with the flight). One riser at most is stepped up or down at a time (0.30 m), so a wall is not climbed; the sides of a flight (the balustrade, the column) and its keep-out zone are solid; the eye eases to each tread in about 0.1 s (`W.fz`, read by `gOff()`), the speed on a flight is half the flat one (Shift and crouch scale it as on the flat), the storey (`W.storey`, `info().storey`, the minimap, rooms, tools, sections) changes on the flight when the tread passes half way between the two floors, `info().stair` is `{ id, tread, treads }` on a flight. The spiral has a 90 degree apron of floor at its foot and its head; the head opens onto the gallery through the mouth between the two guards, the rest of the opening stays a void and a guard. Flying takes off from a flight with the eye where it is.

Settings: "Stairs: climb automatically" (Settings, `ui.stairsAuto`, `app.walk.setStairsAuto(bool)`, `app.walk.stairsAuto()`), off by default: on, E, a click and walking into the foot or the head play the scripted climb. `app.walk.climb({ up })` always plays it (the tour and the checks).

**Adding a flight** (the basement stair, any other). `app.walk.addStair(desc)` returns the id; `app.walk.removeStair(id)`; `app.walk.stairs()` lists the flights (`main` is the house's spiral). Call it after `app.loadWalk()` (the storeys are known), as often as needed (an id registered again replaces it). The walker needs no other change: no obstacle, no trigger.

```js
app.walk.addStair({
  id: 'cellar',                       // optional, default 'stair-N'
  from: [4, 2, -2.6], to: [8.5, 2, 0.001],   // straight flight: [x, y, z] of the foot of the first riser (the lower floor) and of the top edge of the last riser (the upper floor)
  width: 1.0, risers: 14,             // metres, number of risers (risers - 1 treads of depth |to - from| / (risers - 1), rise (to.z - from.z) / risers)
  lo: 0, hi: 1,                       // optional: the storeys at the foot and at the head ({ z, storey } also); default the storeys whose floor is nearest, else none (W.storey stays)
});
app.walk.addStair({ id: 'spiral', mesh: stairMesh });   // a spiral from mesh.userData.stair (railings.js makes it); a mesh without it: its up-facing faces are the treads
app.walk.addStair({ id: 'spiral2', spiral: { cx, cy, rOut, delta, dir, treads, th, top, rise, floor }, rIn: 0.10 });   // the same record by hand
```

A straight flight is entered from its two ends only; inside its rectangle (plus 0.25 m at the sides) the walker must stand on a tread, so `app.walk.blocked(x, y, storey)` is true there for the storeys `lo..hi`. The storeys come from `lo`/`hi`; the floor at the head has to be walkable at that storey (the slab under it, the opening cut where the stair rises), the floor at the foot likewise. Check: `tests/gate/checks/check_building_stairwalk.mjs`.

**Crouch** (walk.js): hold Left Ctrl or C, or tap Ctrl to toggle (Cmd is not a crouch key). The eye eases 0.65 m down in 0.15 s (`W.cr`, the one eye height the walker writes), the
body band and the headroom under a roof slope shrink with it (`blocked(x, y, storey, top)`), the walk is 45 % of its speed. Standing up needs the full headroom
(`canStand`): under a low slope the walker stays down. Shift is unchanged (run). In the air the crouch is frozen, while flying Ctrl stays "fast", the stair
climb starts from the crouched eye and ends standing. Browsers: Ctrl+W closes the tab and a page cannot prevent it outside fullscreen, so a `beforeunload`
question is armed while Ctrl or C is held in first person, the Keyboard Lock API takes W A S D T N Q Space in fullscreen, and C is the safe key. Cmd keyup clears the held
keys (macOS sends none for other keys under Cmd); Ctrl+click is not a context menu while crouched in the lock. `app.walk.info().crouch` is 0..1.

**Ctrl shortcuts in first person** (walk.js): Ctrl is the crouch, so while the mouse is captured Ctrl plus any other key is cancelled and reaches neither the browser's
shortcut (save, print, find, reload) nor the page's own. With the cursor free (X or Esc) they all work again. Ctrl+W, T, N and Tab cannot be cancelled by a page: in
fullscreen the Keyboard Lock API holds them (Chromium only); elsewhere the question on leaving is armed while Ctrl or C is held.

**The walker's body** (walk.js, `bodyTick`): on foot the camera rises and falls once per 0.72 m step (12 mm, 20 mm running, less crouched) and breathes 3.5 mm every 4.4 s while
standing. Only the camera moves: the eye that collides and that `app.walk.info().z` reports does not. None while flying, swimming, on the stair or in a jump, none with
reduced motion or with the page's animation switched off, and `app.walk.setBodyMotion(false)` turns it off (`app.walk.bodyMotion()` reports it). The loading screen shows the bar's value as a percentage (`#ldPct`).

**Walking on the roof** (walk.js, step-walk.js): the roof is a surface. At load the faces of the roof slabs that look up are grouped by plane (`stepWalk.roofBuild`): two planes of about 30 degrees, each with its outline in plan (the convex hull of its vertices), the ridge belonging to both. `roofAt(x, y)` is a few point-in-polygon tests, so nothing is cast per frame, and walk.js asks it only while the walker is on the roof or a flight is coming down. A flight that comes down over a plane lands on it (the eye 1.65 m over the plane at that point); a double Space above it drops the walker onto it. On the roof `W.roof` is set, `W.storey` is the top storey and the eye is the plane height under the feet + the eye height + a jump (`gOff()` follows the plane, so the eye moves smoothly with the slope); the house under the roof does not block, the room is none. A chimney, the weathervane, a mast or a dish (any thing of the page that rises 0.25 m over the plane, found once from the objects) blocks at the walker's radius; the solar modules, the flashing and the roof window frame are lower and are walked over. Walking past the eave is a fall: the eye keeps its height, the fall is at 6 m/s at most and the landing dips like a hop. Jump and double Space work as on the ground (taking off from the roof keeps the eye height). The upper floor is unchanged: a walker on storey 1 is never lifted onto the roof and its headroom rule stands. `app.walk.info().on` is `roof`, `floor` (a floor of the house), `ground`, `platform` (porch, deck, paving) or `air` while flying; `teleport(x, y, { roof: true })` and `enter({ x, y, roof: true })` stand on the roof; `app.walk.roofPlanes()`, `roofAt(x, y)` and `roofBlockers()` say what was found. `check_building_roofwalk.mjs` checks it.

**Swimming** (swim.js, hooks in walk.js): walking onto the open pool drops the walker in (normal gravity, a splash), then the eye floats 0.14 m above the live water level (never under it, no diving; Ctrl/C ignored, Space a small push, double Space flies off). The head bobs: breathing (+-3 cm, 0.4 Hz) when still, a stroke (+-5-6 cm, about 1 Hz, faster with Shift) while swimming at 40 % (Shift 60 %) of the walking speed; only the eye height moves, reduced motion switches it off. The basin walls hold the swimmer; keep moving against a wall for 0.3 s, or at the ladder at once, to climb out (the walker owns the camera during the rise). A closed cover is a low obstacle at the coping and is refused while someone swims (pool.js: cfg.hold, occupied()); frozen water carries the walker. app.walk.swimming(), app.walk.info().swimming, event swim.

**Camera to the face** (tools.js, photos-boot.js): a tool with `raise` (the camera, the thermal camera) comes up to the eye while the right button is held, in the time
of the zoom: the body turns its screen to the view and the screen fills 82 % of the height. The camera's rear screen is painted by its `grab` hook right after the main view is drawn and
before the held scene, so it shows the live view without the body (frame lines, centre mark, zoom).

## Mouse look

`mouse-look.js`, used by `walk.js` and `fly.js`. The view turns only while the pointer lock is the mode's own, not during the glide into first
person or the stair, and never by the first event after the lock is taken. Each sample of a pointermove (the coalesced ones when they add up to the
event) is checked: one far longer than both an allowance for its time (9 px per ms, at least 48 px) and four times the recent good samples is held
back, and used only if the next sample confirms it (a fast flick); a lone spike, or a spike and its correction, is dropped. These are the
Chromium pointer-lock spikes on Windows. After a long frame the hand's movement meanwhile comes as the coalesced samples of one event and is kept;
the movement is never scaled by the frame time. While walking, nothing else writes
the camera: `animateCam` and `frameAll` do nothing in walk and fly, and the orbit controls stay off until the glide out has arrived.
`?lookdebug=1` logs each dropped sample to the console; `app.walk.lookStats()` and `app.fly.lookStats()` count them. `?rawmouse=1` asks for raw
movement (`unadjustedMovement`, Chromium; without support the plain lock): it is off by default because raw counts ignore the system's pointer
speed and acceleration, so the feel changes; `?rawmouse=0.5` scales them. Check: `tests/gate/checks/check_building_look.mjs`.

**Trackpad.** In first person and in flight a two-finger scroll looks around (sideways turns, up and down tilts, with or without the lock; a full
swipe of 800 px is about 73 degrees, slower while zoomed) and a pinch zooms the view between the walking field of view and 28 degrees. The mouse wheel
keeps its job (instruments, flight speed). `classifyWheel` in `mouse-look.js` tells them apart per wheel event: pixels (`deltaMode` 0) with a
sideways delta, a fractional or small (under 40 px) `deltaY`, or a run less than 25 ms apart (unless it is a whole 100 or 120 px step) is a
trackpad; lines and pages are a wheel; a gesture keeps its kind for 300 ms. A pinch is a wheel event with `ctrlKey`; the page does not zoom.
Settings > "Trackpad: scroll looks around" (also the command `walk.trackpad`): auto (the rule above), on (every wheel looks), off (the wheel is
always a wheel). The setting is kept in the saved UI state (`ui.trackpad`). Pinch zoom works in all three.
**Leaving the lock.** After X or Esc the cursor reappears where the browser puts it, not at the crosshair. The aim stays at the crosshair, still
drawn, until the cursor has moved more than 4 px (`app.walk.aimCursor`); then the cursor aims. Check: `tests/gate/checks/check_building_trackpad.mjs`.
