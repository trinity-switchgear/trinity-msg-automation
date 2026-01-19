const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} = require("@whiskeysockets/baileys");

const Pino = require("pino");
const qrcode = require("qrcode-terminal");
const fs = require("fs");

const path = require("path");

// 🔒 Deduplicate messages
const processedMessages = new Set();

// 🔐 ADMIN CONFIG
const ADMINS = ["917021217553@s.whatsapp.net", "222634629456125@lid"];
const USERS_FILE = "./users.json";

// 🕒 Greeting cooldown (8 hours)
const GREETING_COOLDOWN = 8 * 60 * 60 * 1000;
const GREET_FILE = "./greetings.json";
let greetingTimestamps = fs.existsSync(GREET_FILE)
  ? JSON.parse(fs.readFileSync(GREET_FILE))
  : {};

// Load users
let users = [];
if (fs.existsSync(USERS_FILE)) {
  users = JSON.parse(fs.readFileSync(USERS_FILE));
}

// Per-user conversation state
const userState = {};

// ===== JID HEALTH + RETRY SYSTEM =====
const MAX_RETRIES = 2;

// Check if JID is valid/active
async function isJidAlive(sock, jid) {
  try {
    const [result] = await sock.onWhatsApp(jid);
    return result?.exists === true;
  } catch {
    return false;
  }
}

// Remove dead JID from users.json
function removeDeadJid(jid) {
  users = users.filter((u) => u !== jid);
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
  console.log("🗑️ Removed dead JID:", jid);
}

// Send with retry + auto cleanup
async function sendWithRetry(sock, jid, text) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await sock.sendMessage(jid, { text });
      return true;
    } catch (err) {
      console.log(`⚠️ Retry ${attempt} failed for:`, jid);
      if (attempt === MAX_RETRIES) {
        removeDeadJid(jid);
        return false;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// ===== DAILY HEALTH CHECK =====
async function dailyJidHealthCheck(sock) {
  console.log("🩺 Running daily JID health check...");
  for (const user of [...users]) {
    const alive = await isJidAlive(sock, user);
    if (!alive) {
      removeDeadJid(user);
    }
  }
  console.log("✅ Daily JID health check completed");
}

// Schedule daily check at 2:00 AM
function scheduleDailyHealthCheck(sock) {
  const now = new Date();
  const nextCheck = new Date();
  nextCheck.setHours(2, 0, 0, 0);
  if (now > nextCheck) nextCheck.setDate(nextCheck.getDate() + 1);
  const delay = nextCheck - now;
  setTimeout(async function run() {
    await dailyJidHealthCheck(sock);
    setInterval(
      async () => await dailyJidHealthCheck(sock),
      24 * 60 * 60 * 1000,
    );
  }, delay);
}

// ===== START BOT =====
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth");

  const sock = makeWASocket({
    auth: state,
    logger: Pino({ level: "fatal" }),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("📱 Scan this QR code:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log("✅ WhatsApp connected successfully");
      scheduleDailyHealthCheck(sock);
    }

    if (connection === "close") {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !==
        DisconnectReason.loggedOut;

      if (shouldReconnect) startBot();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const msg = messages[0];
    if (!msg?.key?.id) return;

    const jid = msg.key.participant || msg.participant || msg.key.remoteJid;
    console.log("customer JID:", jid);

    // ===== SAVE USERS =====
    const isPrivateChat =
      jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
    const isAdmin = ADMINS.includes(jid);

    if (isPrivateChat && !isAdmin && !msg.key.fromMe) {
      let savedUsers = [];
      if (fs.existsSync(USERS_FILE)) {
        savedUsers = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
      }
      if (!savedUsers.includes(jid)) {
        savedUsers.push(jid);
        fs.writeFileSync(USERS_FILE, JSON.stringify(savedUsers, null, 2));
        users = savedUsers;
        console.log("✅ New customer saved:", jid);
      }
    }

    if (processedMessages.has(msg.key.id)) return;
    processedMessages.add(msg.key.id);
    setTimeout(() => processedMessages.delete(msg.key.id), 60_000);

    if (!msg.message) return;

    const text =
      msg.message.conversation || msg.message.extendedTextMessage?.text || "";
    const message = text.toLowerCase().trim();
    if (msg.key.fromMe && !message.startsWith("/broadcast")) return;

    await new Promise((r) => setTimeout(r, 1500));

    // ===== 🕒 GREETING COOLDOWN =====
    // ===== 🕒 GREETING COOLDOWN (PRIVATE ONLY) =====
    if (isPrivateChat && !msg.key.fromMe) {
      const now = Date.now();

      if (
        !greetingTimestamps[jid] ||
        now - greetingTimestamps[jid] >= GREETING_COOLDOWN
      ) {
        greetingTimestamps[jid] = now;
        fs.writeFileSync(
          GREET_FILE,
          JSON.stringify(greetingTimestamps, null, 2),
        );

        await sock.sendMessage(jid, {
          text: `Hello 👋 
Welcome to *Trinity Electric Syndicate* ⚡
📍 Mumbai

We are suppliers of: 
🔷 Switchgear
🔷 Cables & Wires
🔷 Panels & Electrical Accessories

Type *MENU / START / HI* to see options.`,
        });
      }
    }

    // ===== ADMIN BROADCAST =====
    if (isAdmin && message.startsWith("/broadcast")) {
      const broadcastText = text.replace("/broadcast", "").trim();
      if (!broadcastText) {
        return sock.sendMessage(jid, {
          text: "❌ Usage:\n/broadcast Your message here",
        });
      }

      await sock.sendMessage(jid, {
        text: `📢 Broadcasting to ${users.length} users...`,
      });

      for (const user of [...users]) {
        if (user === jid) continue;

        const alive = await isJidAlive(sock, user);
        if (!alive) {
          removeDeadJid(user);
          continue;
        }

        await sendWithRetry(sock, user, broadcastText);
        await new Promise((r) => setTimeout(r, 2500));
      }

      return sock.sendMessage(jid, { text: "✅ Broadcast completed" });
    }

    // ⚠️ BELOW THIS — YOUR ORIGINAL MENU LOGIC (UNCHANGED)
    if (!userState[jid]) {
      userState[jid] = { step: null, menuActive: false };
    }

    if (["hi", "hii", "hiii", "hello", "menu", "start"].includes(message)) {
      userState[jid] = { step: "MAIN_MENU", menuActive: true };
      return sock.sendMessage(jid, {
        text: `*Thanks for choosing us*

Please choose a menu reply with a number:

1️⃣ Product Catalogue
2️⃣ Get Price / Quotation
3️⃣ Panel Accessories we provide
4️⃣ Brands We Deal In
5️⃣ Store Address & Timing
6️⃣ Talk to a Human`,
      });
    }

    if (!userState[jid].menuActive) return;

    const validInputs = ["0", "1", "2", "3", "4", "5", "6"];
    if (!validInputs.includes(message)) {
      userState[jid].menuActive = false;
      userState[jid].step = null;
      return;
    }

    if (userState[jid].step === "MAIN_MENU") {
      switch (message) {
        case "1":
          userState[jid].step = "PRODUCTS"; // ✅ VERY IMPORTANT
          return sock.sendMessage(jid, {
            text: `📦 *Product Catalogue*

Reply with a number:
1️⃣ Switchgear & MCB
2️⃣ Control Panel Accessories
3️⃣ Industrial Cables
4️⃣ Earthing & Lighting
5️⃣ Timers & Smart Devices
6️⃣ PVC Conduit Pipes
◀️ Reply *MENU or HI* to open menu again.`,
          });

        case "2":
          userState[jid].menuActive = false;
          userState[jid].step = null;
          return sock.sendMessage(jid, {
            text: `💰 *Get Price / Quotation*

Please send:
• Product name
• Quantity
• Brand (if any)

Our team will reply shortly.

Reply *MENU or HI* to open menu again.`,
          });
        case "3":
          userState[jid].menuActive = false;
          userState[jid].step = null;
          return sock.sendMessage(jid, {
            text: `🧰 *Panel Accessories we provide*

✔ Indicator Lamps
✔ Push Buttons
✔ Selector Switches
✔ SMPS
✔ Contactors & Relays
✔ Cooling Fans & Filters

Reply *MENU or HI* to open menu again.`,
          });
        case "4":
          userState[jid].menuActive = false;
          userState[jid].step = null;
          return sock.sendMessage(jid, {
            text: `🏷️ *Brands We Deal In*

✔ SCHNEIDER
✔ L&T
✔ SIEMENS
✔ DANFOSS
✔ Havells
✔ TEKNIC
✔ POLYCAB
✔ FINOLEX
✔ SWITZER
✔ INDFOS
✔ WIKA
✔ APAR

Reply *MENU or HI* to open menu again.`,
          });
        case "5":
          userState[jid].menuActive = false;
          userState[jid].step = null;
          return sock.sendMessage(jid, {
            text: `📍 *Store Address & Timing*

Trinity Electric Syndicate
154, Shamaldas Gandhi Marg, Kalbadevi Road, 
Mumbai – 400002

🕘 Mon–Sat: 10:00 AM – 7:00 PM
Sunday: Closed

Reply *MENU or HI* to open menu again.`,
          });
        case "6":
          userState[jid].menuActive = false;
          userState[jid].step = null;
          return sock.sendMessage(jid, {
            text: `👨‍💼 *Talk to a Human*

Please type your query.
Our executive will connect shortly.


Reply *MENU or HI* to open menu again.`,
          });
      }
    }

    if (userState[jid].step === "PRODUCTS") {
      switch (message) {
        case "1": {
          const files = [
            {
              path: "catalogs/legrant_switchgear_mcb.pdf",
              name: "Legrant_Switchgear.pdf",
            },
            {
              path: "catalogs/hager_switchgear_panel.pdf",
              name: "Hager_Switchgear.pdf",
            },
            {
              path: "catalogs/l&t_switchgear.pdf",
              name: "L&T_Switchgear.pdf",
            },
          ];

          for (const file of files) {
            const filePath = path.join(__dirname, file.path);
            await sock.sendMessage(jid, {
              document: fs.readFileSync(filePath),
              mimetype: "application/pdf",
              fileName: file.name,
            });
            await new Promise((r) => setTimeout(r, 1500)); // small delay
          }

          return;
        }

        case "2": {
          const files = [
            {
              path: "catalogs/l&t_control_panel.pdf",
              name: "L&T_Control_Panel.pdf",
            },
            {
              path: "catalogs/hager_switchgear_panel.pdf",
              name: "Hager_Control_Panel_Accessories.pdf",
            },
          ];

          for (const file of files) {
            const filePath = path.join(__dirname, file.path);
            await sock.sendMessage(jid, {
              document: fs.readFileSync(filePath),
              mimetype: "application/pdf",
              fileName: file.name,
            });
            await new Promise((r) => setTimeout(r, 1500)); // small delay
          }

          return;
        }

        case "3":
          return sock.sendMessage(jid, {
            text: `🔌 *Industrial Cables*

    ✔ Copper / Aluminium
    ✔ Armoured / Unarmoured
    ✔ Control & Power Cables

    We will Quote as per requirement as there are frequent changes in Raw material pricing.


    Reply *MENU or HI* to open menu again.`,
          });
        case "4":
          return sock.sendMessage(jid, {
            text: `💡 *Earthing & Lighting*

    ✔ Earthing Electrodes
    ✔ GI / Copper Strips
    ✔ Industrial Lights

    Reply *MENU or HI* to open menu again.`,
          });
        case "5": {
          const files = [
            {
              path: "catalogs/agri_smart_devices.pdf",
              name: "AGRI_Smart_Devices.pdf",
            },
            {
              path: "catalogs/ohm_assisstant_brochure.pdf",
              name: "OHM_Assistant_Brochure.pdf",
            },
            {
              path: "catalogs/switzer_smart_switches.pdf",
              name: "Switzer_Pressure_Switches.pdf",
            },
          ];

          for (const file of files) {
            const filePath = path.join(__dirname, file.path);
            await sock.sendMessage(jid, {
              document: fs.readFileSync(filePath),
              mimetype: "application/pdf",
              fileName: file.name,
            });
            await new Promise((r) => setTimeout(r, 1500)); // delay between sends
          }

          return;
        }

        case "6": {
          const files = [
            {
              path: "catalogs/blp_pipes.pdf",
              name: "BLP_PVC_Conduit_Pipes.pdf",
            },
            {
              path: "catalogs/precision_pipes.pdf",
              name: "Precision_PVC_Conduit_Pipes.pdf",
            },
          ];

          for (const file of files) {
            const filePath = path.join(__dirname, file.path);
            await sock.sendMessage(jid, {
              document: fs.readFileSync(filePath),
              mimetype: "application/pdf",
              fileName: file.name,
            });
            await new Promise((r) => setTimeout(r, 1500));
          }

          return;
        }

        case "0":
          userState[jid].step = "MAIN_MENU";
          return sock.sendMessage(jid, {
            text: "⬅️ Back to Main Menu. Reply *MENU or HI*",
          });
      }
    }
  });
}

startBot();
