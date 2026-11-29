# FZK-Haus: a house as a 3D knowledge graph

**[▸ Open the house →](building.html)**

A small detached house you can orbit, cut, walk through and query. The walls,
doors and rooms come from a real IFC model. The wiring, pipes, heating, solar
panels and structure on top are a design we made for it, kept as a second graph.
The weather at the house, hour by hour, is a third. Every panel on the page reads
those graphs with SPARQL in the browser. The page is in English, Spanish and German.

<figure class="fig-center">
  <img src="img/building-guide.png" alt="The FZK-Haus page: a two-storey house with a pitched roof in a garden under a low sun, with a top bar of menus, a rail of side panels on the left and a status bar at the bottom.">
  <figcaption>The house at the default hour. Menus at the top, panels on the left, the console and the other tabs at the bottom.</figcaption>
</figure>

## Three graphs

**The house.** AC20-FZK-Haus is an openly licensed IFC4 sample building
published by KIT. We parse it with [IfcOpenShell](https://ifcopenshell.org) and
write three layers of RDF:

- [BOT](https://w3id.org/bot) for the spatial breakdown: site, building,
  storey, space, element.
- `cad:` for the IFC specifics: class, material, which elements bound a room,
  which rooms are adjacent, which wall a window fills.
- geo3 for geometry: each element has a 3D point and a bounding box, in
  metres, in the building's own frame.

**The services.** The IFC file has no wiring or pipes, so this layer is
invented, but it is designed for this house and placed on its real walls:

- electrical: grid connection, consumer unit, two RCDs, breakers, circuits,
  sockets, switches, lights, smoke detectors;
- cold and hot water, drainage, underfloor heating with a heat pump, one A/C
  unit, ventilation with heat recovery, the network;
- structure: strip foundations, bearing walls, lintels, floor joists, roof
  timbers, and which element bears on which;
- what a thermal model needs: surfaces with areas, orientations and U-values,
  window g-values, room volumes, the site's latitude, longitude and true north;
- states and state variables: a door is open or closed, a room has a
  temperature with named ranges (cold, comfortable, warm), and rules say what
  follows from what.

It uses [Brick](https://brickschema.org) (`brick:feeds`), QUDT units, SOSA
observations and a small `sys:` vocabulary. It has 21,961 triples. Labels are
tagged in English, Spanish and German, so filter on the language:
`FILTER(lang(?label) = "en")`. Room names from the IFC file are German
(`"Küche"@de`).

The solar array on the roof (24 modules in three strings), the inverter, the
battery and the connections to the street (a pole with the meter, the water
meter pit, a telephone pole) are part of this design, and so are the circuits and
the figures for the energy model. None of it exists in the IFC, and none of it is
a real installation. The services layer is CC0.

**The weather.** Hourly weather at the house, from two sources, both CC BY 4.0
with a required attribution that the page shows in the Weather panel and in About:

- the PVGIS typical meteorological year (JRC, European Commission): twelve real
  months of different years joined, so it is neither a real year nor a forecast;
- the Open-Meteo archive for the calendar year 2025 (ERA5-based reanalysis).

Both are reanalysis on a grid of 10 to 25 km, not a station at the house. The
page turns the hours into eleven run-time state variables of the site
(temperature, wind, irradiance, precipitation, snow depth and others) and into
what you see: sky, light, clouds, rain, snow, fog and wind in the trees.

The files are on R2, not in the repository:
`cad/fzk-haus-2016-12-21.rete`, `cad/fzk-haus-systems-2026-11-29.rete` and
`cad/fzk-haus-weather-2026-11-29.rete`. The geometry is one Draco-compressed GLB
of 167 KB. Without the services or the weather file the page still opens, as a
plain house viewer.

## The page

**Top bar.** Five menus: View, Layers, Simulate, Tools, About. `Ctrl+K` opens
a search over commands, rooms, elements and devices. `?` lists the keys.

**Viewport.** Drag to orbit, right-drag to pan, scroll to zoom, click to
select. Press `4` for four views (plan, two elevations and 3D) and `1` to go
back. A section cuts the house along X, Y or Z. First person puts you on the
floor with WASD and the mouse, Space jumps; `X` frees the mouse and a click
captures it again, `E` uses what is under the crosshair. Fly mode (`Shift+F`)
has no floor. The ground can be cut away to show the foundations. A right click
(or a long press) opens a menu for what is under the pointer: open a door, show
its readings, trace its supply, hide it, show the weather on empty ground or sky.
A small plan in the corner shows where you are and takes a click to go there.

**Doors and windows.** Click one and open it. Hinged leaves swing, the terrace
door slides, the two windows that are fixed glass stay shut. You can see
through an open window from either side.

**Sun.** The clock in the corner shows the hour and the sun's height. Change
the date and time, or play a day; the shadows follow the site's real
orientation. The arc of the sun and the path of the moon are drawn, and the sun
paths of the whole year can be added. Outdoor lights and the house's lights come
on at dusk by themselves unless you have switched one by hand.

**Weather.** The page opens with the typical year of today's date. The Weather
panel (and tab) chooses the source (typical year, the real 2025, or off), shows the
hour now, and simulates on top of the data: a preset (clear, overcast, rain, snow,
fog, heat wave, cold snap, storm) or your own temperature, cloud, rain and wind.
One switch, "Show the weather in the 3D view", turns the look on or off; the data
keeps driving the thermal day and the energy model either way. The house stays
readable in any weather. Rain with a window open, snow on the roof and storm wind
are written to the log and shown in the status bar. A readings card shows the
weather now.

**Side panels.** Explore (classes, storeys, search), Display (every switch of what
is drawn in one place, with Defaults), Services (one switch per system, x-ray,
isolate, taps, the flow animation), Sun and look, Thermal, Weather, States (doors,
windows and state variables) and Queries. Services are shown at the start except
the underfloor loops and the structure. Runs inside the house lie in the walls and
floors: they show in x-ray, with isolate, in a section cut, and for what you
select or trace.

**Inspector.** What is selected: an element, a room, a device, a pipe run, a
structural member, a surface. A device shows its supply path as a vertical
stepper from the street to it, and its relations as links. A readings card shows
gauges and plots for a room, a door or window or a device (a model, not sensor
data).

**Layout.** The bottom panel can sit on the right, the side panels collapse, and
`Z` focuses the viewport. The theme, density, units and language are in Settings
(changing the language reloads the page). *Tools > Copy a link* puts the view in
the address: camera, date, layers, weather, energy what-if, dock and more.

**Bottom tabs.**

- *Console*: SPARQL against either graph, with ready examples.
- *Results*: the rows; clicking one selects it in 3D.
- *Graph*: the whole graph as clusters. Group by class, system or room, open a
  cluster to see its members, show only what is around the selection, select in
  either direction. Edges can be boxes, a grid or orthogonal, and flow where
  something flows.
- *Validate*: SHACL. Nineteen example shapes, such as "bathroom sockets are
  behind an RCD" or "every label exists in three languages"; edit one and run
  it.
- *Scenarios*: trip a breaker, close the water main, switch the heat pump off,
  take a bearing wall out. The page shows what stops working, and the list
  equals what the SPARQL query over `brick:feeds` or `sys:bearsOn` returns.
- *Thermal*: a simple hourly model of one day, room by room, from the data
  above and the sun (or the weather source).
- *Energy*: the solar array, the inverter, the battery and the grid for a day
  and for the year, in kilowatt-hours and euros, with a flat and a time-of-use
  tariff and what-if changes (battery size, shading, persons). With a weather
  source on the year is every day of that source; without one it is one typical
  day a month.
- *Weather*: the day and the year of the source, and SPARQL on the weather graph.
- *Logs*: every command and every tool call.

**Reset** (Tools menu) puts back the view, the states, or everything, and can
be undone.

## Limits

- The services, the structure and the thermal inputs are a plausible design,
  not a survey. The wall U-value assumes insulation the IFC file does not
  record.
- The thermal day is a rough model for showing how the data connects. Do not
  size a heat pump with it.
- The energy model is simple and runs on typical climate or on one year of
  reanalysis. It is not a yield forecast and not a quote, the tariffs are round
  figures, and there is no payback figure on purpose.
- The weather is a grid cell of 10 to 25 km, not a station at the house. The
  typical year is twelve months of different years. Snow and rain effects are a
  picture of the data, not a weather model.
- The structural scenario follows `sys:bearsOn`. It is a load path, not a
  structural analysis.
- Section cuts are capped approximately.
- The engine ignores `sh:sparql` constraints for now, so the example shapes
  use core SHACL only.

## Agents

In a browser with WebMCP the page registers 73 tools, among them
`select_element`, `set_element_state`, `set_sun`, `set_section`, `walk`,
`run_sparql`, `run_shacl`, `apply_scenario`, `trace_supply`,
`trace_load_path`, `run_thermal_day`, `set_value`, `reset`, `run_energy_year`,
`get_weather`, `set_weather_scenario` and `get_readings`. The page
follows what the agent does and the Logs tab records each call. Without WebMCP
nothing is registered. The same calls are on `window.reteBuildingTools`.

## The same data in the playground

Open [`fzk-haus`](playground.html#dataset=fzk-haus&load=lazy) to query the
house graph with no rendering in the way. The module layout of the page is in
[`docs/building/README.md`](https://github.com/caviri/rete/blob/main/docs/building/README.md).
