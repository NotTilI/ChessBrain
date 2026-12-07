# ChessBrain

Spiele Schach gegen **ChessBrain**, eine Schach-KI, die nur durch Partien gegen sich selbst gelernt hat
(AlphaZero-Prinzip: neuronales Netz + Monte-Carlo-Baumsuche).

Die Seite läuft komplett im Browser: Das Netz rechnet mit TensorFlow.js auf deiner Grafikkarte,
es wird kein Server gebraucht.

- **Bewertungsleiste** links neben dem Brett
- **Zugbewertung** (an/aus): jeder deiner Züge wird von „Bester Zug“ bis „Patzer“ eingestuft
- **Verlauf** mit Rückblick (◀ ▶ oder Pfeiltasten) und PGN-Export
- **Erweiterte Optionen**: Trainingsstand des Modells und Aufwand (Simulationen pro Zug) wählen

Neue Modelle kommen während des Trainings automatisch dazu (alle 25 Iterationen) und stehen in
`models/manifest.json`.

Figuren: Colin M. L. Burnett, CC BY-SA 3.0 (über chessground) · Regeln: chess.js · Netz: TensorFlow.js
