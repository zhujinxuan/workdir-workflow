# CGCS2000 CRS Reference

## Quick Lookup: Zone Number → EPSG

### 3-degree Gauss-Kruger (zone-prefixed false easting)

```
EPSG = 4488 + zone_number
CM = zone × 3
False Easting = zone × 1,000,000 + 500,000
```

| EPSG | Zone | Central Meridian | False Easting |
|------|------|------------------|---------------|
| 4513 | 25 | 75°E | 25,500,000 |
| 4514 | 26 | 78°E | 26,500,000 |
| 4515 | 27 | 81°E | 27,500,000 |
| 4516 | 28 | 84°E | 28,500,000 |
| 4517 | 29 | 87°E | 29,500,000 |
| 4518 | 30 | 90°E | 30,500,000 |
| 4519 | 31 | 93°E | 31,500,000 |
| 4520 | 32 | 96°E | 32,500,000 |
| 4521 | 33 | 99°E | 33,500,000 |
| 4522 | 34 | 102°E | 34,500,000 |
| 4523 | 35 | 105°E | 35,500,000 |
| 4524 | 36 | 108°E | 36,500,000 |
| 4525 | 37 | 111°E | 37,500,000 |
| 4526 | 38 | 114°E | 38,500,000 |
| 4527 | 39 | 117°E | 39,500,000 |
| 4528 | 40 | 120°E | 40,500,000 |
| **4529** | **41** | **123°E** | **41,500,000** |
| 4530 | 42 | 126°E | 42,500,000 |
| 4531 | 43 | 129°E | 43,500,000 |
| 4532 | 44 | 132°E | 44,500,000 |
| 4533 | 45 | 135°E | 45,500,000 |

### 3-degree Gauss-Kruger CM (500,000 false easting)

```
EPSG = 4534 + (CM - 75) / 3
False Easting = 500,000
```

| EPSG | Central Meridian |
|------|------------------|
| 4534 | 75°E |
| 4535 | 78°E |
| ... | ... |
| 4545 | 108°E |
| ... | ... |
| 4554 | 135°E |

### 6-degree Gauss-Kruger (zone-prefixed)

```
EPSG = 4478 + zone_number
CM = 6 × zone - 3
```

| EPSG | Zone | Central Meridian |
|------|------|------------------|
| 4500 | 22 | 129°E |
| 4501 | 23 | 135°E |

### 6-degree Gauss-Kruger CM (500,000 false easting)

| EPSG | Central Meridian |
|------|------------------|
| 4502 | 75°E |
| 4503 | 81°E |
| ... | ... |
| 4512 | 135°E |

## How to Determine CRS from Coordinates

1. Look at X coordinate magnitude:
   - X ~ 41,500,000 → zone 41 → EPSG:4529
   - X ~ 500,000 → CM type, check Y and context

2. Verify with known location:
   - 吉林 (Jilin) ~124°E, 45°N → zone 41 (CM 123°E) = EPSG:4529
   - 北京 (Beijing) ~116°E, 40°N → zone 39 (CM 117°E) = EPSG:4527

3. When in doubt, use the lookup formula to verify.

## Common Mistakes

- **EPSG 4511 ≠ zone 41**: 4511 is "CM 129E" (6-degree CM type, false easting 500,000)
- **Zone ≠ CM**: Zone-prefixed false easting (e.g., 41,500,000) vs CM type (500,000)
- Always verify CRS definition via `pyproj.CRS.to_wkt()` before assuming
