// Every incident is a small hidden puzzle. The caller only hears Kev's
// description; the model sees the whole card and plays it straight.
//
// symptoms  - what Kev can see, hear or smell. He describes these honestly.
// cause     - the truth. Kev does not know it and must not say it outright.
// fix       - what has to happen, in order. Steps can be done in any wording.
// traps     - plausible wrong moves and what happens if the caller orders one.
// clues     - things Kev only notices if the caller asks the right question.

export const INCIDENTS = [
  {
    id: "hot-aisle",
    title: "Rack 3 is cooking",
    opening:
      "Oh thank god, somebody picked up. Hi, it's Kev, the night intern. Rack three is beeping like crazy and it's really hot in here. Like, sauna hot. What do I do?",
    symptoms: [
      "rack 3 shows 47 degrees and climbing",
      "it is quiet in the room, quieter than usual",
      "a cleaning cart is parked near the back wall",
    ],
    cause:
      "the cleaner unplugged the air conditioning unit to plug in a floor polisher. The polisher is still plugged into the AC socket.",
    fix: [
      "unplug the floor polisher from the wall socket behind the cart",
      "plug the air conditioning unit back in",
    ],
    traps: [
      { move: "reboot or power cycle the servers", result: "they come back even hotter and one throws a thermal alarm" },
      { move: "open the door to the hallway", result: "the hallway alarm goes off, nothing cools down" },
      { move: "pour water or use a fire extinguisher", result: "Kev refuses, that sounds like a firing offense" },
    ],
    clues: [
      "if asked about noise: the big AC unit on the back wall is silent, no hum at all",
      "if asked about the AC: its little display is dark",
      "if asked about the socket or the cart: there is an orange cable from the polisher going into the socket behind the AC",
    ],
  },
  {
    id: "cat",
    title: "Pixel is on the core switch",
    opening:
      "Hey, hi, it's Kev in the server room. Half the office network just went down, and, um, the office cat is involved. Please help.",
    symptoms: [
      "the core network switch lights are blinking in a weird pattern",
      "Pixel the office cat is lying across the top of the switch, purring",
      "every few seconds a port goes dark and comes back",
    ],
    cause:
      "Pixel is lying on the patch cables and kneading them with her paws, pulling the uplink cable half out of port 48.",
    fix: [
      "get Pixel off the switch gently, for example lure her with food (Kev has a tuna sandwich)",
      "push the uplink cable in port 48 back in until it clicks",
    ],
    traps: [
      { move: "shout at the cat or grab her fast", result: "Pixel panics, launches off and rips out three more cables" },
      { move: "restart the switch", result: "everything goes dark for two minutes and Pixel stays put, offended" },
    ],
    clues: [
      "if asked what the cat is doing: she is kneading the cables with her paws",
      "if asked which port: port 48, labeled UPLINK, the cable looks half out",
      "if asked about food: Kev has a tuna sandwich in his bag",
    ],
  },
  {
    id: "coffee-kvm",
    title: "The console is typing by itself",
    opening:
      "Hi, it's Kev. Okay, so, the production console is typing by itself. Like a ghost. It keeps writing letters into the database screen. I'm kind of freaking out.",
    symptoms: [
      "the console on the main screen keeps filling with the letter j",
      "there is a sticky smell of coffee",
      "the database admin screen is open and the text is going into it",
    ],
    cause: "Kev spilled his latte on the shared keyboard an hour ago and the j key is stuck down.",
    fix: [
      "unplug the keyboard from the console or the KVM switch",
      "close the half-typed command without pressing enter, for example press escape with a different keyboard or log out",
    ],
    traps: [
      { move: "press enter", result: "the database tries to run a command made of j's, throws an error, and uptime drops" },
      { move: "reboot the database server", result: "the database restarts slowly, the stuck key keeps typing after it comes back" },
    ],
    clues: [
      "if asked about the keyboard: it is sticky and smells like vanilla latte",
      "if asked what he did earlier: he admits, quietly, he kind of spilled coffee on it",
      "if asked which key: it's always the letter j",
    ],
  },
  {
    id: "disk-full",
    title: "The shop shows error 500",
    opening:
      "Hey, Kev here, the night intern. The shop website just says error five hundred and the monitoring screen is all red. Something about a disk? Can you walk me through it?",
    symptoms: [
      "the monitor says disk on web-01 is at 100 percent",
      "the website shows error 500",
      "a terminal is already open and logged into web-01",
    ],
    cause:
      "someone left debug logging on after a deploy and the file /var/log/shop/debug.log grew to 900 gigabytes.",
    fix: [
      "find what is using the space, for example with du or by looking in /var/log",
      "empty or delete the huge debug.log file",
      "turn debug logging off in the shop config, or restart the shop service",
    ],
    traps: [
      { move: "delete anything in /var/lib or the database folder", result: "the product database disappears and everything gets much worse" },
      { move: "reboot web-01", result: "it reboots, the disk is still full, the site is still down" },
    ],
    clues: [
      "if asked what is big, or if they tell him to run du: /var/log/shop is 900 gigabytes",
      "if asked what is in that folder: one file, debug.log, last changed one second ago",
      "if asked about the config: there is a line that says log level debug",
    ],
  },
  {
    id: "dns",
    title: "The website says hello world",
    opening:
      "Hi, it's Kev from the server room. Customers are emailing that our website shows a page that just says, quote, hello world, test test. I didn't touch anything, I swear.",
    symptoms: [
      "the real web servers are all green and healthy",
      "the website loads a test page that says hello world test test",
      "an email from the day shift says they were testing something in staging",
    ],
    cause:
      "the day shift changed the DNS A record for www to point at the staging server's address and forgot to change it back.",
    fix: [
      "open the DNS settings for the website",
      "change the www record back to the production address, which is written on a sticky note on the monitor",
    ],
    traps: [
      { move: "restart the web servers", result: "they restart fine, still showing the test page" },
      { move: "delete the www record", result: "now the website doesn't load at all" },
    ],
    clues: [
      "if asked about DNS or the domain: the www record points to an address ending in dot 77",
      "if asked which address is production: a sticky note on the monitor says prod ends in dot 10",
      "if asked about the day shift email: it says testing new homepage on staging, back soon",
    ],
  },
  {
    id: "ups",
    title: "The power just went out",
    opening:
      "Hello? Hi, it's Kev. The power just went out in the whole building and there's this battery box screaming at me. The screen says twenty percent. What do I do?",
    symptoms: [
      "the main lights are off, only emergency lights",
      "the UPS battery is beeping and says 20 percent",
      "the generator outside is not running",
    ],
    cause:
      "the generator's fuel valve was left closed after maintenance, so it cranks but never starts.",
    fix: [
      "shut down the servers that are not important to save battery, like the test servers",
      "go to the generator and open the yellow fuel valve",
      "press the generator start button",
    ],
    traps: [
      { move: "unplug the UPS or turn it off", result: "everything instantly loses power, uptime crashes" },
      { move: "keep pressing start without checking anything", result: "the generator coughs and dies again, battery drops" },
    ],
    clues: [
      "if asked about the generator: it coughs when you press start, then dies",
      "if asked to look closer at the generator: there is a yellow lever pointing sideways, with a tag that says fuel",
      "if asked which servers matter: the test rack is labeled TEST, safe to shut down",
    ],
  },
  {
    id: "cron",
    title: "The app server is crawling",
    opening:
      "Hey, Kev in the server room. The main app server is super slow and the fans are going crazy. It started right at three o'clock. Any ideas?",
    symptoms: [
      "the app server CPU is at 100 percent",
      "fans are very loud",
      "it started exactly at 3:00",
    ],
    cause:
      "a cron job called backup_final_FINAL2.sh starts every night at 3:00 and is compressing the whole disk, including old backups, over and over.",
    fix: [
      "find the process using the CPU, for example with top",
      "stop that process (kill it)",
      "disable the cron job so it does not start again tomorrow",
    ],
    traps: [
      { move: "reboot the server", result: "it comes back and the script starts again right away" },
      { move: "pull the power cable", result: "the server goes down hard, uptime drops a lot" },
    ],
    clues: [
      "if they say to run top or check processes: the top process is called backup_final_FINAL2.sh",
      "if asked about scheduled tasks or cron: there is a line that runs it every day at 3 AM",
    ],
  },
  {
    id: "screaming",
    title: "Something in rack 5 is screaming",
    opening:
      "Hi, it's Kev. There is a horrible screaming noise coming from rack five. I'm not joking. And the storage screen just went yellow.",
    symptoms: [
      "a high-pitched whine coming from the storage array in rack 5",
      "the storage status is yellow, degraded",
      "it smells a little like hot plastic",
    ],
    cause: "one of the two cooling fans in the storage array has a broken bearing and is about to die.",
    fix: [
      "find which fan, there is an orange light next to fan 2",
      "get a spare fan from the drawer labeled SPARES",
      "swap fan 2 for the spare, the fans are hot-swappable so nothing needs to be shut down",
    ],
    traps: [
      { move: "power off the storage array", result: "every app that uses storage goes down" },
      { move: "pull out a disk", result: "the array starts a slow rebuild and turns red" },
    ],
    clues: [
      "if asked about lights: there is an orange light next to a slot marked FAN 2",
      "if asked about spare parts: the drawer under rack 4 says SPARES and has two boxed fans",
      "if asked if he can swap it live: the sticker says hot swap OK",
    ],
  },
];

export function pickIncident(exclude = []) {
  const pool = INCIDENTS.filter((i) => !exclude.includes(i.id));
  const list = pool.length ? pool : INCIDENTS;
  return list[Math.floor(Math.random() * list.length)];
}
