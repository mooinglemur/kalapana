"""Writes a minimal poptracker pack for TUNIC: one map with a location and an entrance. Usage: make_pack.py <zip>"""
import json
import struct
import sys
import zipfile
import zlib


def png(width, height):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = (b"\0" + b"\x30\x50\x30" * width) * height
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


maps = [{"name": "Overworld", "img": "images/overworld.png", "location_size": 20, "location_border_thickness": 2}]
locations = [
    {"name": "Changing Room", "sections": [{"name": "Normal Chest"}], "map_locations": [{"map": "Overworld", "x": 60, "y": 60}]},
    {"name": "Start", "sections": [{"name": "Menu -> Overworld"}], "map_locations": [{"map": "Overworld", "x": 140, "y": 60}]},
]
with zipfile.ZipFile(sys.argv[1], "w") as pack:
    pack.writestr("maps/maps_pop.json", json.dumps(maps))
    pack.writestr("images/overworld.png", png(240, 160))
    pack.writestr("locations/locations_pop_er.json", json.dumps(locations))
    pack.writestr("locations/locations_breakables.json", "[]")
    pack.writestr("locations/locations_fuses.json", "[]")
