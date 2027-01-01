# mwi-companion

A userscript for [Milky Way Idle](https://www.milkywayidle.com), made for phones. It shows profit per hour, buy and sell prices, gear upgrades, scroll gains, the best use of labyrinth tokens, combat XP, which ability book gives the most XP or profit for its price, labyrinth clear chances, the best ability triggers for the labyrinth, the best next gear upgrade per loadout for labyrinth clears, a guild shrine shopping list, and how many actions your open tasks need in total, inside the game.

It only shows information. It never plays for you: the Market buttons open the game's own market page, and "All but 1" and "Fill in … for your tasks" fill in an amount that you still confirm yourself.

> **Made for personal use.** I built this for myself and don't offer support for a wider audience, so don't expect help, fixes or new features on request. You're free to use it as you wish. The bundled parts listed under Credits keep their own licences.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net) in your browser.
2. Open [mwi-companion.user.js](https://raw.githubusercontent.com/vetplantje/mwi-companion/main/mwi-companion.user.js) and confirm the install.
3. Reload the game and tap the compass in the side menu.

Tampermonkey finds new versions by itself. To update right away, open the Companion, go to Settings and tap "Check for updates", or open the same link again.

## Where things are

- **Now**: what needs doing, and shortcuts to the most common questions.
- **Skills**: profit, tasks, gear and scrolls.
- **Combat**: the best zone, and which ability to level.
- **Labyrinth**: rooms, gear, abilities and what to buy with tokens.
- **Guild**: shrine shopping list and trials.
- **Settings**: the button next to the close button.

## Guild trials

If a separate guild trial script is installed next to it, the Companion adds a Trials page under Guild with your assignment for the week and tells you when that script has an update. That script is not part of this repo. The Companion only reads the assignment it saved in your browser. Without it, the page stays hidden.

## What it loads

- Market prices from the game's own website.
- Price history from [azhu949/mwi-market-history](https://github.com/azhu949/mwi-market-history).
- The lz-string library from cdnjs.

Your settings and results stay in your browser.

## Credits

The combat engine is bundled from the [MWI Combat Simulator](https://github.com/shykai/MWICombatSimulatorTest) by AmVoidGuy, shykai and contributors (MIT). It includes heap-js by Ignacio Lago (BSD 3-Clause). Both licences are in the script.
