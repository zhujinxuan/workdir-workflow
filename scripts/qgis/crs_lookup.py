"""
Utility script to determine CGCS2000 CRS from coordinates.

Usage:
    uv run python crs_lookup.py 41567222.64 4946744.36
    uv run python crs_lookup.py --zone 41
    uv run python crs_lookup.py --cm 123
"""
import sys
from pyproj import CRS


def get_zone_from_coords(x: float, y: float) -> dict:
    zone = int((x - 500000) / 1000000)
    if 25 <= zone <= 45:
        epsg = 4488 + zone
        cm = zone * 3
        return {
            'epsg': epsg,
            'zone': zone,
            'cm': cm,
            'type': '3-degree zone',
            'crs': CRS.from_epsg(epsg),
        }
    return None


def get_epsg_from_zone(zone: int) -> dict:
    if 25 <= zone <= 45:
        epsg = 4488 + zone
        cm = zone * 3
        return {
            'epsg': epsg,
            'zone': zone,
            'cm': cm,
            'type': '3-degree zone',
            'crs': CRS.from_epsg(epsg),
        }
    if 22 <= zone <= 23:
        epsg = 4478 + zone
        cm = 6 * zone - 3
        return {
            'epsg': epsg,
            'zone': zone,
            'cm': cm,
            'type': '6-degree zone',
            'crs': CRS.from_epsg(epsg),
        }
    return None


def get_epsg_from_cm(cm: float) -> dict:
    if cm % 3 == 0 and 75 <= cm <= 135:
        zone = int(cm / 3)
        epsg = 4488 + zone
        return {
            'epsg': epsg,
            'zone': zone,
            'cm': cm,
            'type': '3-degree zone',
            'crs': CRS.from_epsg(epsg),
        }
    if cm % 6 == 0 and 75 <= cm <= 135:
        epsg = 4502 + int((cm - 75) / 6)
        return {
            'epsg': epsg,
            'cm': cm,
            'type': '6-degree CM',
            'crs': CRS.from_epsg(epsg),
        }
    return None


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return

    if sys.argv[1] == '--zone':
        zone = int(sys.argv[2])
        result = get_epsg_from_zone(zone)
        if result:
            print(f"Zone {zone} → EPSG:{result['epsg']} ({result['type']})")
            print(f"  Central Meridian: {result['cm']}°E")
            print(f"  CRS Name: {result['crs'].name}")
        else:
            print(f"Zone {zone} not found in CGCS2000")

    elif sys.argv[1] == '--cm':
        cm = float(sys.argv[2])
        result = get_epsg_from_cm(cm)
        if result:
            print(f"CM {cm}°E → EPSG:{result['epsg']} ({result['type']})")
            print(f"  Zone: {result['zone']}")
            print(f"  CRS Name: {result['crs'].name}")
        else:
            print(f"CM {cm}°E not found in CGCS2000")
            print("CM must be a multiple of 3 (for 3-degree zones)")

    else:
        x = float(sys.argv[1])
        y = float(sys.argv[2])
        result = get_zone_from_coords(x, y)
        if result:
            print(f"Coordinates ({x}, {y}) appear to be in:")
            print(f"  EPSG:{result['epsg']} ({result['type']})")
            print(f"  Zone: {result['zone']}")
            print(f"  Central Meridian: {result['cm']}°E")
            print(f"  CRS Name: {result['crs'].name}")
        else:
            print(f"Could not determine CRS for ({x}, {y})")
            print("X coordinate doesn't match zone-prefixed pattern (25-45)")


if __name__ == '__main__':
    main()
