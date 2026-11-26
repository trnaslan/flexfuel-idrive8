# Flex Fuel + Burble for iDrive 8

Two apps in this repository (MGU Store shows each as its own tile):

- **Flex Fuel** (`apps/flex_fuel`): tank level, ethanol % of the fuel, blend calculator, refuelling log.
- **Burble** (`apps/burble`): when the tune's overrun burble is on (driving mode + rpm range + accelerator
  released; defaults for the RSA B48 300 hp tune: Sport, 1000 - 6000 rpm), burbles per drive and in total, and the
  engine unit's catalyst / particulate filter temperature models (DME 5896 / 582F / OBD 3C, 579B), catalyst oxygen
  storage (5433) and knock adaptation (554A), with warnings. Read only: it does not change the burble.

## Flex Fuel

**Yakıt deposu seviyesi ve yakıttaki etanol oranı, aracın kendi ekranında.** An unofficial app for BMW iDrive 7 / 8
head units (MGU), installed from the [MGU Store](https://github.com/robertnisipeanu/mgu-store).

| Page | What it shows |
|---|---|
| **Fuel** | Tank level (% of your tank size, litres, range), ethanol % of the fuel (E-number), litres of ethanol / petrol in the tank, left / right tank halves, the engine unit's own tank reading, adapted fuel quality (RON) |
| **Blend** | The next fill-up: how many litres of E85 and of normal petrol to add to reach your target ethanol % with a full tank, and the lowest / highest E% a full tank can reach from here |
| **Refuels** | Every fill-up the app saw (tank up by 4 l or more), ethanol before and 15 min after |

## Where the values come from

Nothing is written to the car: every request is a read (`kit/runtime/readonly-diag.js` refuses anything else).

| Value | Source |
|---|---|
| Tank litres, range, left / right half | instrument cluster over SOME/IP: `KombiIF.statusRangeTankStatus` |
| Ethanol % | engine unit (DME 0x12), UDS `22 55 0D` (PROZENT_ALK_KRST, u8 × 100/255); OBD-II PID `52` as a fallback |
| Tank (engine unit), halves | DME `583B`, `5949`, `594A` |
| Fuel quality | DME `5776` (0 = RON 98, 1 = RON 91) |

**About the ethanol value:** it is the value the engine unit works with. With a flex fuel kit (ethanol sensor + CAN
analyser) and a flex-fuel tune it follows the sensor; on a stock engine unit it may be an estimate or a fixed number.
Compare it once with your tuning app; *Settings > Diagnostics as QR* shows the raw replies, and *Settings > Ethanol
value from* picks DME 550D or OBD PID 52.

## Settings

Fuel tank size (for the %), target ethanol % for the blend calculator, ethanol in the E85 at your station, ethanol
in your normal petrol, ethanol source, low fuel warning, renderer, demo data.

## Install

1. Push this repository to your GitHub account.
2. In the MGU Store on the car, add the repository as a source (as with MeTube) and install **Flex Fuel**. The
   store also installs the GPU renderer (`idrive7-renderd`) the app draws with.
3. The store builds the app on the car with BMW's SDK taken from your own unit (`oap-sdk/` is never in git).

Offline preview on a PC (no car, demo data):

    python3 kit/tools/build.py --preview-only flex_fuel
    node kit/tools/preview.js dist/flex_fuel preview render BTN_PAGE render BTN_PAGE render

## Credits and licence

The app kit (`kit/`, `deploy/`, `mgu-repo.json`) is from
[cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT), including the
DME identifier tables the values above were taken from. See `LICENSE` and `NOTICE.md`.

Unofficial and experimental. Not affiliated with or endorsed by BMW. Use at your own risk; don't operate it while
driving.
