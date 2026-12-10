# Lépcsőfok Lite 🪜

Egyszerű, önállóan hosztolható angol tanuló app. **Passkey-jel** lépsz be (nincs e-mail, nincs jelszó), megadod a saját **Gemini API kulcsodat**, és minden nap friss, mesterséges intelligenciával generált feladatokat kapsz. Az app a hibáid alapján folyamatosan becsli a szintedet (A1–C2), és grafikonokon mutatja a haladást.

- 🔑 **Passkey belépés** e-mail nélkül (ujjlenyomat, arc, PIN, telefon QR-kóddal)
- ✨ **Napi AI-feladatok** (Gemini): nyelvtan, szókincs, fordítás, hallás utáni értés, beszéd
- 📱 **Mobilbarát, telepíthető (PWA)**: alsó navigációs sáv, saját ikon és név a kezdőképernyőn (Android: ⋮ → Alkalmazás telepítése; iPhone: Megosztás → Főképernyőhöz adás)
- 🗣️ **Beszélgetés a napi feladatok között**: minden adag zárófeladata egy 2–3 perces élő szerepjáték, amit az AI a gyenge pontjaidra szab
- 🔁 **Ingyenes tartalék modellek**: Gemma 4 (ugyanazzal a Gemini kulccsal) és opcionálisan Groq (pl. `openai/gpt-oss-120b`, ingyenes kulcs: console.groq.com/keys) vagy Meta AI (Muse modellek, Meta Model API, kulcs: dev.meta.ai; fizetős, a `muse-ember-1.1` 2026.12.15-ig ingyenes) — ha a Gemini napi kerete elfogy, automatikusan átvált
- 🎧 **Élő beszélgetés (Gemini Live)**: valós idejű hangos beszélgetés AI tanárral, szerepjátékokkal; a végén értékelés, ami beszámít a szintbe
- 🧪 **Modell-teszt**: kategóriánként (szöveg, felolvasás, Live) kipróbálja a kulcsodhoz elérhető modelleket, és a legmagasabb működőt választja
- 🔊 **Gemini hangmodellek**: felolvasás TTS-sel (párbeszédeknél két hanggal), a kiejtésedet pedig a Gemini hangértése értékeli
- 📈 **Szintbecslés** skill-enként (Elo-szerű, 0–600 skála ↔ CEFR), gyenge pontok követése; a következő feladatok ezekre fókuszálnak
- 🗑️ **Nincs tárolt feladat**: minden feladat menet közben készül és csak a böngésző memóriájában él; a szerver csak az eredményeidet és a szintbecslést tárolja
- 🍓 **Raspberry Pi + Docker**, egyetlen paranccsal telepíthető

## Telepítés (egy parancs)

Raspberry Pi-n (64 bites Raspberry Pi OS ajánlott) vagy bármilyen Linuxon:

```bash
curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | bash
```

A script szükség esetén telepíti a Dockert, letölti a repót a `~/lepcsofok-lite` mappába, és elindítja a konténert. Ugyanez a parancs **frissít** is.

### HTTPS – cloudflared tunnel

A böngészők passkey-t csak **HTTPS-en és domain néven** engednek (kivéve `localhost`). A HTTPS-t a **Cloudflare Tunnel** (cloudflared) adja, külön proxy konténer nem kell. A tunnel ingress szabálya mutasson az appra:

```yaml
ingress:
  - hostname: angol.example.com
    service: http://localhost:3000
  - service: http_status:404
```

(Vagy a Cloudflare Zero Trust felületén: *Public hostname* → `HTTP` → `localhost:3000`.) A WebSocket (élő beszélgetés) a tunnelen alapból működik.
Ha a cloudflared is Docker-konténerben fut, a service legyen `http://<pi-ip>:3000` vagy közös Docker hálózaton `http://lepcsofok-lite:3000`.

### Első lépések

1. Nyisd meg az oldalt, adj meg egy becenevet, és hozz létre passkey-t.
2. A Beállításokban add meg a Gemini API kulcsodat (ingyen: <https://aistudio.google.com/apikey>; az új `AQ.…` és a régi `AIza…` formátum is jó). A kulcs a szerveren AES-256-GCM-mel titkosítva tárolódik. Mentéskor lefut a modell-teszt, ami a legmagasabb működő modelleket választja ki (később a „🧪 Modellek tesztelése” gombbal újrafuttatható).
3. „Mai adag generálása” – és indulhat a tanulás.
4. Ha már létrehoztad a fiókodat, a `.env`-ben állítsd `ALLOW_SIGNUP=false`-ra, majd `docker compose up -d`.

## Hogyan működik?

| Rész | Megoldás |
|---|---|
| Feladatgenerálás | a modell-teszt által választott szöveges modell JSON módban; a szerver megtervezi, melyik készségből milyen nehézségű feladat kell, a Gemini kitölti |
| Élő beszélgetés | Gemini Live (pl. `gemini-4-live`, a modell-teszt választja) WebSocketen; a böngésző a Pi-hez csatlakozik, a Pi tartja a Gemini kapcsolatot, így a kulcs nem kerül a böngészőbe. Mikrofon: 16 kHz PCM, válasz: 24 kHz PCM, élő átirat mindkét oldalról. A végén a szöveges modell értékeli (beszéd, nyelvtan, szókincs) |
| Modell-teszt | a `models` listát kategóriákra bontja, rangsorolja (verzió > pro > flash > lite, stabil > preview), és felülről lefelé ténylegesen kipróbálja: szöveg-generálás, TTS-hívás, Live `setupComplete` |
| Felolvasás | `gemini-2.5-flash-preview-tts` (állítható), 12 választható hang, párbeszédnél többhangos TTS; hiba esetén a böngésző beszédszintézise |
| Beszédértékelés | a böngésző felvételét 16 kHz-es WAV-ként a Gemini kapja, átírja és értékeli (tartalom, nyelvtan, kiejtés) |
| Fordítás / szabad válasz | a Gemini pontozza, javítja és megnevezi a hibatípust |
| Szintbecslés | készségenként Elo-szerű pontszám: `várható = 1/(1+e^((nehézség−szint)/70))`, a hibák alapján frissül; 100 pont = egy CEFR-szint |
| Gyenge pontok | a hibás témák időben csillapított súlyozással; a következő adag kb. fele ezekre fókuszál |
| Tárolás | egyetlen `db.json` a Docker volume-ban: passkey-k, titkosított kulcs, pontszámok, eredmény-napló (feladat nélkül) |

A modelleket a Beállításokban a kulcsodhoz elérhető modellek közül választhatod.

## Kezelés

```bash
cd ~/lepcsofok-lite
docker compose logs -f          # naplók
docker compose restart          # újraindítás
docker compose down             # leállítás
```

Mentés: `docker run --rm -v lepcsofok-lite_lepcsofok-data:/d -v "$PWD":/b alpine tar czf /b/backup.tgz -C /d .`

## Fejlesztés

```bash
npm install
npm start      # http://localhost:3000
npm test
```

Licenc: MIT
