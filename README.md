# ChessBrain

Play chess against **ChessBrain**, a chess AI that learned only by playing against itself
(the AlphaZero approach: a neural network plus Monte Carlo tree search).

The site runs entirely in your browser: the network is evaluated with TensorFlow.js on your GPU,
no server needed.

- **Evaluation bar** next to the board
- **Move review** (on/off): each of your moves is rated from "Best move" to "Blunder"
- **History** with step-through (◀ ▶ or arrow keys) and PGN export
- **Arrows and highlights** like on chess.com: right-click a square to highlight it, right-drag to draw an arrow
  (Shift = green, Ctrl = blue, Alt = yellow); a left click clears them
- **Advanced options**: pick the training stage of the model and the effort (simulations per move).
  The switch is off whenever the page loads, and the newest model is always selected.

New models are added automatically during training (every 25 iterations) and are listed in
`models/manifest.json`.

Chess pieces by Colin M. L. Burnett, CC BY-SA 3.0.
