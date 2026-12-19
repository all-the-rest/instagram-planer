# UI-Redesign – Vorschlag von Astra (2026-12-18)

**Status:** Done — Konzept B (Leuchttisch) als Grundarchitektur umgesetzt,
ergänzt um den Prüfmodus aus A und den Entscheidungseingang aus C. Grundlage:
die Screenshots aus `docs/assets/` (Stand nach dem UI-Polish).

## Umsetzung (2026-12-18)

Der Entwurf ist ein bildzentrierter Arbeitsraum: Galerie mit Titelbildern oben,
große Bildbühne in der Mitte, kontextbezogener Inspektor rechts. Der
Karussell-Leuchttisch zeigt alle Bilder als nummerierte Kacheln, sortierbar per
Drag & Drop, Pfeiltasten, Pos1 und Ende; Titelbild und Entfernen mit Rückfrage
sowie Rückgängig sind direkt an der Kachel. Die Telefonansicht ist ein
bewusst gerufener Prüfmodus mit „Beitrag", „Bild" (Zoom, Prüfmarkierungen) und
„Profil" (3 × 3); Story behält Risikozonen und „Nur Bild". Die untere
Aktionsleiste leitet den nächsten Schritt aus dem Entwurf ab und verweist für
die Freigabe ausschließlich auf `igplan approve` im Terminal. Das Archiv zeigt
Ideen-Karten vor der umschaltbaren, filterbaren Abdeckungstabelle; der Betrieb
sitzt in einem einklappbaren Header-Panel.

Bewusst offen: eine dauerhafte, serverseitige „Sichtprüfung erledigt"-Markierung
gibt es nicht (dafür gibt es keine API-Route); das Häkchen gilt nur für die
laufende Ansicht. Das Entfernen von Bildern wird acht Sekunden lokal
zurückgehalten, damit „Rückgängig" ohne neue Server-Route funktioniert; danach
geht der DELETE über die bestehende API.

## Wave 3 – Entscheidungseingang (2026-12-18)

Der Entscheidungseingang aus Konzept C ist jetzt ein gemeinsamer, einklappbarer
Bereich in der Kopfzeile: Vorschläge, gelbe Sichtprüfungen, unbestätigte
Personen und Konflikte aus **allen** Entwürfen, gruppiert nach Entwurf und
filterbar nach Art, Entwurf und Zustand (offen/erledigt). Ein Klick öffnet den
Entwurf und den passenden Inspektor-Tab bzw. das betroffene Bild. Vorschläge
zeigen die aktuelle und die vorgeschlagene Caption als Vorher/Nachher und lassen
die Wirkung in der Beitrags-Vorschau ansehen, ohne den Entwurf zu ändern;
Übernehmen bleibt ausdrücklich. Vorschläge mit veralteter Basisrevision tragen
ein Badge „veraltet – Basis Rev. N, aktuell Rev. M" und bieten kein Übernehmen
an.

Bewusst offen: Konflikteinträge gibt es nur für den gerade geöffneten Entwurf
(polling über die bestehende Route); „Sichtprüfung notiert" bleibt eine lokale
Markierung dieser Sitzung, da es dafür keine API-Route gibt.

## Wave 4 – Visuelles Archiv (2026-12-18)

Vor der Abdeckungstabelle stehen jetzt Serienkarten mit lokalem Bildvorschaubild
(über `GET /api/v1/media/:id/preview`, nur bei verifizierter Foto-Verknüpfung;
sonst ein ehrlicher Platzhalter „Kein verknüpftes Bild"). Jede Karte trägt einen
verständlichen deutschen Zustand („Noch kein bestätigter Beitrag", „Bereits
veröffentlicht", „Weitere Aufnahmen verfügbar", „Datenlage unvollständig",
„Nur Story/Reel oder Kooperation", „Geplant", „Entwurf vorhanden" …). Der neue
Serienzustands-Filter ist mit dem bestehenden Definitions- und Zustandsfilter
der Tabelle kombinierbar; die Tabelle bleibt als umschaltbare Detailansicht.

Entwürfe entstehen heute über `POST /api/v1/drafts` (Human-Session) – im
Galerie-Formular „Neuer Entwurf" und aus den Serienkarten mit „Aus Serie Entwurf
erstellen". `/api/v1/drafts` ist damit auch POST; Bilder werden beim Anlegen
angehängt (`PATCH`/`DELETE` auf einzelne Bilder bleibt menschlich). „Serie
merken" und „IDs kopieren" bleiben als Zwischenspeicher erhalten, sind aber
nicht mehr der einzige Weg in die Entwurfsarbeit (#35).

## Wave 5 – Freigabeabzug (2026-12-18)

Der „Freigabeabzug" ist eine read-only Prüfkopie als Dialog: Konto, alle Medien
als Thumbnails in Reihenfolge (Titelbild markiert), öffentlicher Text,
Personen/Erwähnungen inklusive Bestätigungsstand, Zeitpunkt/Planung, Revision,
Status und Ziel(e) aus der operatorischen Jobübersicht. Er öffnet sich über den
immer erreichbaren Button im Entwurfsheader sowie über den grünen
Aktionsleisten-Schritt „Keine offenen Blockaden – Freigabe vorbereiten". Bei
offenen Punkten bleibt die Aktionsleiste beim nächsten Schritt; der Abzug ist
trotzdem einsehbar und listet die offenen Punkte ausdrücklich auf. Der Dialog
enthält **keinen** Freigabe-Button und verweist ausschließlich auf den
geschützten menschlichen Weg `igplan approve` im Terminal.

## Ausgangsbeobachtung

Die Oberfläche denkt in Entwürfen, Revisionen und Datensätzen; die Nutzerin ist
Fotografin und denkt in Motiven, Serien und Geschichten. Das eigentliche Foto
nimmt im geöffneten Feed-Entwurf nur rund 28 % der Bildschirmbreite ein,
während viel Fläche leer bleibt.

## Drei Gesamtkonzepte

### A – Das Studio

„Zeig mir, was meine Follower sehen werden." Ein Beitrag als Arbeitsraum:
Entwürfe links, große Vorschau in der Mitte, rechts nur die Werkzeuge dieses
Beitrags. Vorschau mit drei Ansichten: Beitrag, Profil, Bild. Die rechte Spalte
wechselt von „Bearbeiten" zu „Prüfen" (offene Sichtprüfungen, Bestätigungen).
Gut für Einzelbeiträge, Storys und die abschließende Sichtprüfung.

### B – Der Leuchttisch (Empfehlung als Grundarchitektur)

„Lass mich aus guten Bildern eine gute Geschichte machen." Die Bildserie ist
die zentrale Einheit, angelehnt an Kontaktbogen/Fotobuch:

- Start als Galerie laufender Arbeiten mit Titelbildern statt Textzeilen
- Karussell-Bilder groß nebeneinander: sortieren per Drag & Drop oder
  Tastatur, Titelbild ausdrücklich wählen, vergleichen, einzelne Bilder
  entfernen, Kommentare direkt am Bild
- Die Telefon-Vorschau wird ein bewusst aufgerufener **Prüfmodus** statt
  ständiger Rahmen
- Abschluss: ein nicht mehr editierbarer Freigabeabzug

### C – Die Redaktionsmappe

„Zeig mir nur, was meine Entscheidung braucht." Ein visueller Posteingang für
Entscheidungen: Sichtprüfung, Textvorschlag, Personenbestätigung – jeweils mit
Vorher/Nachher, Wirkung in der Vorschau und klarer Übernahme/Verwerfen-Wahl.
Kein gewöhnlicher Chat, sondern das, was ein Chat schlecht kann: Bilder und
Änderungen nachvollziehbar machen.

## Empfehlung

**B als Grundarchitektur**, ergänzt um den Prüfmodus aus A und den
Entscheidungseingang aus C:

    Archiv/Idee ─┐
                 ├─► LEUCHTTISCH ─► PRÜFUNG ─► FREIGABEABZUG
    Agent ───────┘   auswählen,     Beitrag       Fassung
                     ordnen, texten erleben       bestätigen

## Was bleibt, was fliegt, was wird umgebaut

- **Entwurfsliste → Galerie** mit Titelbild, Arbeitstitel, offener Entscheidung;
  technische IDs nur in Details, bei geöffnetem Entwurf als schmale Leiste.
- **Telefon-Preview → Prüfmodus** mit echter Größe, Zoom, Profil-Raster,
  Risikozonen; Prozentfelder hinter „Bereiche anpassen".
- **Hinweise-Spalte → Inspektor** für das ausgewählte Objekt (Foto, Beitrag,
  Vorschlag, Prüfung, Archivserie); „öffentlich" vs. „interne Notiz" direkt am Feld.
- **Archiv-Tabelle → visuelles Serienarchiv** mit Bildvorschau und Filtern;
  Tabelle bleibt als umschaltbare Detailansicht.
- **Ideen-Karten** mit echtem Anlass und belegtem Bildbestand, oberhalb der
  administrativen Abdeckung.
- **Betriebs-Panel → Statusanzeige** in der Kopfzeile, Details auf Abruf,
  Stopp-Funktionen jederzeit erreichbar.

## Die fünf nächsten Umbauten

1. Offenen Entwurf zum bildzentrierten Arbeitsraum machen (Liste raus, Bild
   groß, Betrieb auslagern)
2. Echter Karussell-Leuchttisch (große nummerierte Kacheln, Sortieren per
   Tastatur/Drag, Undo)
3. Kommentare und Agentenvorschläge an ihren Gegenstand binden (ein Klick vom
   Hinweis zum betroffenen Bild, Vorher/Nachher)
4. Prüfung und Freigabe als eigenen Abschluss mit Aktionsleiste
   („1 Sichtprüfung offen → Bild 2 prüfen")
5. Startseite und Archiv zu einer visuellen Sammlung verbinden

## Bewusst nicht bauen

Kalender-Startseite, Kennzahlen-Dashboard, Dauer-Chat rechts, vollständige
Instagram-Nachbildung, dauerhaft sichtbare technische Komplexität.
