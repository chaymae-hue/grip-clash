# Grip Clash: 2-player online arm wrestling

**Play:** https://chaymae-hue.github.io/grip-clash/

1. Player 1 clicks **Create room** and shares the 4-letter code.
2. Player 2 enters the code and clicks **Join**. It works from any laptop, on any network.
3. Both players click **I'm ready**.
   No one to play with? Pick Easy, Medium or Hard and click **Play vs Robot**.
4. Mash **SPACE** (or the PUSH button) to push.
5. When an arrow appears, press that **arrow key** first to get a big surge. The wrong key stuns you.
6. Mashing too fast drains your stamina. The first player to win 2 rounds wins the match.

Moves are sent through a free public relay (MQTT over secure WebSockets), so it works between any two networks. The room creator's browser runs the match, so keep that tab open and in front.

Local run (optional): `npm install && npm start` and open http://localhost:3000

## Photo credits
Free-license photos from Pexels (free to use and modify):
- Arms: photo by Ave Calvar Martinez (pexels.com/photo/4092135), cut out from its background
- Bar background: photo by Negative Space (pexels.com/photo/34650)
