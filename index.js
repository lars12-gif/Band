import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
} from '@whiskeysockets/baileys';
import pino from 'pino';

// ================= إعدادات البوت والسرعة =================
const BOT_PHONE_NUMBER = '9647703270534'; // رقم البوت بدون +
const MAX_ATTEMPTS = 1;                 // الحد الأقصى لمحاولات الإضافة
const RETRY_DELAY_MS = 1000;             // 1000 = مرة بالثانية | 200 = 5 مرات بالثانية
// =========================================================

const state = {
    workGroupId: null,       // قروب العمل (*work)
    savedMessage: null,      // الرسالة المحفوظة (*ms)
    targetNumber: null,      // الرقم المستهدف (*cn)
    targetJid: null,         // JID المستهدف
    targetGroup: null,       // القروب المستهدف (*gp)
    cachedGroups: [],        // قائمة القروبات المرقمة
    awaitingGroupPick: false // انتظار اختيار رقم القروب بعد *gp
};

const logger = pino({ level: 'silent' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractText(msg) {
    const m = msg.message;
    if (!m) return '';
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        ''
    ).trim();
}

function normalizePhone(raw) {
    let digits = String(raw).replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    return digits;
}

function extractNumberFromVcard(vcard) {
    if (!vcard) return null;
    const waidMatch = vcard.match(/waid=(\d+)/i);
    if (waidMatch) return waidMatch[1];

    const telMatch = vcard.match(/TEL[^:]*:([+\d\s\-()]+)/i);
    if (telMatch) return normalizePhone(telMatch[1]);

    return null;
}

function extractContactNumber(msg) {
    const m = msg.message;
    const quoted = m?.extendedTextMessage?.contextInfo?.quotedMessage;

    const contactMsg = m?.contactMessage || quoted?.contactMessage;
    if (contactMsg?.vcard) {
        return extractNumberFromVcard(contactMsg.vcard);
    }

    const contactsArr = m?.contactsArrayMessage?.contacts || quoted?.contactsArrayMessage?.contacts;
    if (contactsArr?.length > 0 && contactsArr[0].vcard) {
        return extractNumberFromVcard(contactsArr[0].vcard);
    }

    return null;
}

async function startBot() {
    const { state: authState, saveCreds } = await useMultiFileAuthState('./auth_session');
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: authState.creds,
            keys: makeCacheableSignalKeyStore(authState.keys, logger)
        },
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false
    });

    // طلب رمز الاقتران تلقائياً للرقم المحدد
    if (!sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(BOT_PHONE_NUMBER);
                console.log(`\n🔑 رمز الاقتران للرقم +${BOT_PHONE_NUMBER}: ${code}\n`);
            } catch (err) {
                console.error('خطأ في طلب رمز الاقتران:', err.message);
            }
        }, 2500);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
        if (connection === 'open') {
            console.log('✅ تم الاتصال بواتساب بنجاح! البوت جاهز ويعمل بأقصى سرعة.');
        } else if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`⚠️ انقطع الاتصال (كود: ${statusCode}). إعادة الاتصال: ${shouldReconnect}`);
            if (shouldReconnect) startBot();
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const chatId = msg.key.remoteJid;
            const sender = msg.key.participant || chatId;
            const text = extractText(msg);
            const msgType = Object.keys(msg.message)[0];

            console.log(`[LOG] الدردشة: ${chatId} | المرسل: ${sender} | النوع: ${msgType} | النص: "${text}"`);

            if (chatId === 'status@broadcast') continue;

            if (state.awaitingGroupPick && /^\d+$/.test(text) && chatId === state.workGroupId) {
                const idx = parseInt(text, 10) - 1;
                if (state.cachedGroups[idx]) {
                    state.targetGroup = state.cachedGroups[idx];
                    state.awaitingGroupPick = false;
                    await sock.sendMessage(chatId, {
                        text: `✅ تم تحديد القروب المستهدف:\n*${state.targetGroup.subject}*`
                    });
                    continue;
                }
            }

            if (!text.startsWith('*')) continue;

            const [rawCmd] = text.split(/\s+/);
            const cmd = rawCmd.toLowerCase();
            const argText = text.slice(rawCmd.length).trim();

            try {
                if (cmd === '*work') {
                    if (!chatId.endsWith('@g.us')) {
                        await sock.sendMessage(chatId, { text: '❌ هذا الأمر يعمل داخل القروبات فقط.' });
                        continue;
                    }
                    state.workGroupId = chatId;
                    await sock.sendMessage(chatId, {
                        text: '✅ تم تنصيب هذا القروب كـ *مركز العمل (Work Group)* للبوت.'
                    });
                }

                else if (cmd === '*info') {
                    const infoText = [
                        '📋 *قائمة أوامر البوت:*',
                        '',
                        '• `*work` : تحديد القروب الحالي كمركز عمل للبوت.',
                        '• `*ms <الرسالة>` : حفظ الرسالة (بأي طول ومع الروابط) لإرسالها قبل الإضافة.',
                        '• `*cn <الرقم>` : تحديد الرقم المستهدف، أو إرسال/الرد على جهة اتصال بأمر `*cn`.',
                        '• `*gp` : عرض كل القروبات المرقمة، ثم أرسل الرقم (أو `*gp <رقم>`) للاختيار.',
                        '• `*dn` : تنفيذ إرسال الرسالة وإضافة الشخص للقروب المحدد.',
                        '• `*info` : عرض هذه القائمة.'
                    ].join('\n');
                    await sock.sendMessage(chatId, { text: infoText });
                }

                else if (cmd === '*ms') {
                    const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
                    const quotedText = quoted
                        ? (quoted.conversation || quoted.extendedTextMessage?.text || quoted.imageMessage?.caption || '')
                        : '';
                    const finalMsg = argText || quotedText;

                    if (!finalMsg) {
                        await sock.sendMessage(chatId, {
                            text: '❌ اكتب الرسالة بعد `*ms` أو قم بالرد على رسالة بأمر `*ms`.'
                        });
                        continue;
                    }
                    state.savedMessage = finalMsg;
                    await sock.sendMessage(chatId, {
                        text: `✅ تم حفظ الرسالة في الذاكرة المؤقتة (${finalMsg.length} حرف).`
                    });
                }

                else if (cmd === '*cn') {
                    let num = extractContactNumber(msg);
                    if (!num && argText) {
                        num = normalizePhone(argText);
                    }

                    if (!num || num.length < 7) {
                        await sock.sendMessage(chatId, {
                            text: '❌ لم يتم العثور على رقم صحيح. أرسل `*cn 2015...` أو رد على جهة اتصال بـ `*cn`.'
                        });
                        continue;
                    }

                    state.targetNumber = num;
                    state.targetJid = `${num}@s.whatsapp.net`;
                    await sock.sendMessage(chatId, {
                        text: `✅ تم حفظ الرقم المستهدف: \`+${num}\``
                    });
                }

                else if (cmd === '*gp') {
                    if (argText && /^\d+$/.test(argText)) {
                        const idx = parseInt(argText, 10) - 1;
                        if (state.cachedGroups[idx]) {
                            state.targetGroup = state.cachedGroups[idx];
                            state.awaitingGroupPick = false;
                            await sock.sendMessage(chatId, {
                                text: `✅ تم تحديد القروب المستهدف:\n*${state.targetGroup.subject}*`
                            });
                            continue;
                        }
                    }

                    const groupsObj = await sock.groupFetchAllParticipating();
                    const groupsList = Object.values(groupsObj);
                    state.cachedGroups = groupsList;
                    state.awaitingGroupPick = true;

                    if (groupsList.length === 0) {
                        await sock.sendMessage(chatId, { text: '❌ البوت غير منضم لأي قروب حالياً.' });
                        continue;
                    }

                    const lines = groupsList.map((g, i) => `${i + 1}. ${g.subject}`);
                    await sock.sendMessage(chatId, {
                        text: `📂 *قائمة القروبات (${groupsList.length}):*\n\n${lines.join('\n')}\n\nأرسل رقم القروب أو \`*gp <الرقم>\` لتحديده.`
                    });
                }

                else if (cmd === '*dn') {
                    const reportTo = state.workGroupId || chatId;

                    if (!state.targetGroup) {
                        await sock.sendMessage(reportTo, { text: '❌ حدد القروب المستهدف أولاً بأمر `*gp`.' });
                        continue;
                    }
                    if (!state.targetJid) {
                        await sock.sendMessage(reportTo, { text: '❌ حدد الرقم أو جهة الاتصال أولاً بأمر `*cn`.' });
                        continue;
                    }

                    // محاولة إرسال الرسالة المحفوظة (لا يوقف الإضافة إذا فشل الإرسال)
                    let msgNote = '';
                    if (state.savedMessage) {
                        try {
                            await sock.sendMessage(state.targetGroup.id, { text: state.savedMessage });
                        } catch (sendErr) {
                            console.log(`[MSG SKIP] تعذر إرسال الرسالة: ${sendErr.message}`);
                            msgNote = '\n⚠️ ملاحظة: لم تصل الرسالة للقروب (قد يكون الشات مسكراً).';
                        }
                    }

                    // تنفيذ الإضافة حتى لو لم تصل الرسالة
                    let added = false;
                    let lastStatus = 'unknown';

                    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                        try {
                            const res = await sock.groupParticipantsUpdate(
                                state.targetGroup.id,
                                [state.targetJid],
                                'add'
                            );
                            const status = String(res?.[0]?.status || '');
                            lastStatus = status;

                            console.log(`[ADD] محاولة ${attempt}/${MAX_ATTEMPTS} | الرقم: ${state.targetNumber} | الحالة: ${status}`);

                            if (status === '200' || status === '409') {
                                added = true;
                                break;
                            }
                        } catch (err) {
                            lastStatus = err.message;
                            console.log(`[ADD ERROR] محاولة ${attempt}/${MAX_ATTEMPTS}: ${err.message}`);
                        }

                        if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS);
                    }

                    if (added) {
                        await sock.sendMessage(reportTo, {
                            text: `✅ تمت إضافة +${state.targetNumber} إلى قروب *${state.targetGroup.subject}* بنجاح.${msgNote}`
                        });
                    } else {
                        await sock.sendMessage(reportTo, {
                            text: `❌ فشلت إضافة +${state.targetNumber} إلى قروب *${state.targetGroup.subject}* بعد ${MAX_ATTEMPTS} محاولات. (آخر حالة: ${lastStatus})${msgNote}`
                        });
                    }
                }
            } catch (err) {
                console.error(`[CMD ERROR] (${cmd}):`, err);
            }
        }
    });
}

startBot();
