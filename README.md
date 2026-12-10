# Lépcsőfok Lite 🪜

Egyszerű, önállóan hosztolható angol tanuló app. **Passkey-jel** lépsz be (nincs e-mail, nincs jelszó), megadod a saját **Gemini API kulcsodat**, és minden nap friss, mesterséges intelligenciával generált feladatokat kapsz. Az app a hibáid alapján folyamatosan becsli a szintedet (A1–C2), és grafikonokon mutatja a haladást.

- 🔑 **Passkey belépés** e-mail nélkül (ujjlenyomat, arc, PIN, telefon QR-kóddal)
- ✨ **Napi AI-feladatok** (Gemini): nyelvtan, szókincs, fordítás, hallás utáni értés, beszéd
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

### HTTPS – a passkey-hez kell!

A böngészők passkey-t csak **biztonságos kapcsolaton és domain néven** engednek (IP-címen nem), kivéve a `localhost`-ot. Válassz egyet:

1. **Saját domain + automatikus HTTPS** (a domain mutasson a Pi-re, a 80/443-as port legyen nyitva):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | DOMAIN=angol.example.com bash
   ```
   Ilyenkor egy Caddy konténer Let's Encrypt tanúsítványt kér.
2. **Tailscale** (nem kell portot nyitni, csak a saját eszközeidről érhető el):
   ```bash
   sudo tailscale serve --bg 3000
   ```
   Ezután: `https://<pi-neve>.<tailnet>.ts.net`
3. **Cloudflare Tunnel**: irányítsd a tunnelt a `http://localhost:3000`-ra.

### Első lépések

1. Nyisd meg az oldalt, adj meg egy becenevet, és hozz létre passkey-t.
2. A Beállításokban add meg a Gemini API kulcsodat (ingyen: <https://aistudio.google.com/apikey>). A kulcs a szerveren AES-256-GCM-mel titkosítva tárolódik.
3. „Mai adag generálása” – és indulhat a tanulás.
4. Ha már létrehoztad a fiókodat, a `.env`-ben állítsd `ALLOW_SIGNUP=false`-ra, majd `docker compose up -d`.

## Hogyan működik?

| Rész | Megoldás |
|---|---|
| Feladatgenerálás | `gemini-2.5-flash` (állítható) JSON módban; a szerver megtervezi, melyik készségből milyen nehézségű feladat kell, a Gemini kitölti |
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
