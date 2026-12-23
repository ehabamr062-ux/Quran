// Prayer-time logic shared with the old Firebase functions version.
// Pure Web APIs only (fetch/Intl), so it runs unchanged in a
// Cloudflare Worker and in Node tests.

const PRAYER_KEYS = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const PRAYER_NAMES_AR = {
    Fajr: 'الفجر',
    Dhuhr: 'الظهر',
    Asr: 'العصر',
    Maghrib: 'المغرب',
    Isha: 'العشاء'
};
const PRAYER_TITLES_AR = {
    Fajr: '🌙 أذان الفجر',
    Dhuhr: '☀️ أذان الظهر',
    Asr: '🌤️ أذان العصر',
    Maghrib: '🌅 أذان المغرب',
    Isha: '🌃 أذان العشاء'
};
const ALLOWED_METHODS = new Set([1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
const ALLOWED_PRE_MINUTES = new Set([0, 5, 10, 15, 30, 45, 60]);

function validTimezone(value) {
    const timezone = String(value || 'Africa/Cairo');
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
        return timezone;
    } catch (e) {
        return 'Africa/Cairo';
    }
}

function validateSettings(input) {
    const data = input || {};
    const location = data.location || {};
    const lat = Number(location.lat);
    const lng = Number(location.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90
        || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        throw new Error('invalid-location');
    }
    const method = Number(data.method);
    const school = Number(data.school);
    if (!ALLOWED_METHODS.has(method) || ![0, 1].includes(school)) {
        throw new Error('invalid-prayer-method');
    }
    const alertSettings = {};
    for (const key of PRAYER_KEYS) {
        const item = (data.alertSettings && data.alertSettings[key]) || {};
        const preMinutes = Number(item.preMinutes);
        alertSettings[key] = {
            enabled: item.enabled !== false,
            preMinutes: ALLOWED_PRE_MINUTES.has(preMinutes) ? preMinutes : 15
        };
    }
    return {
        location: {
            lat: Number(lat.toFixed(4)),
            lng: Number(lng.toFixed(4))
        },
        method,
        school,
        hijriAdjustment: Math.max(-2, Math.min(2, Number(data.hijriAdjustment) || 0)),
        timezone: validTimezone(data.timezone),
        preNotify: data.preNotify !== false,
        soundEnabled: data.soundEnabled !== false,
        alertSettings
    };
}

function datePartsInTimezone(instantMs, timezone) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date(instantMs));
    const values = {};
    for (const part of parts) {
        if (part.type !== 'literal') values[part.type] = Number(part.value);
    }
    return { year: values.year, month: values.month, day: values.day };
}

function addDays(parts, days) {
    const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    return {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate()
    };
}

function dateKey(parts) {
    const pad = value => String(value).padStart(2, '0');
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function apiDate(parts) {
    const pad = value => String(value).padStart(2, '0');
    return `${pad(parts.day)}-${pad(parts.month)}-${parts.year}`;
}

function parseClock(value) {
    const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const second = Number(match[3] || 0);
    if (hour > 23 || minute > 59 || second > 59) return null;
    return { hour, minute, second };
}

function timezoneOffsetMs(timezone, instantMs) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    }).formatToParts(new Date(instantMs));
    const values = {};
    for (const part of parts) {
        if (part.type !== 'literal') values[part.type] = Number(part.value);
    }
    const asUtc = Date.UTC(
        values.year, values.month - 1, values.day,
        values.hour, values.minute, values.second
    );
    return asUtc - Math.floor(instantMs / 1000) * 1000;
}

function zonedWallTimeToMs(parts, value, timezone) {
    const clock = parseClock(value);
    if (!clock) return NaN;
    const guessUtc = Date.UTC(
        parts.year, parts.month - 1, parts.day,
        clock.hour, clock.minute, clock.second
    );
    let instant = guessUtc - timezoneOffsetMs(timezone, guessUtc);
    const corrected = guessUtc - timezoneOffsetMs(timezone, instant);
    if (corrected !== instant) instant = corrected;
    return instant;
}

async function fetchJson(url, fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
        const response = await fetchImpl(url, {
            signal: controller.signal,
            headers: { Accept: 'application/json' }
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
    } finally {
        clearTimeout(timer);
    }
}

async function fetchAladhanDay(parts, settings, fetchImpl) {
    const params = new URLSearchParams({
        latitude: String(settings.location.lat),
        longitude: String(settings.location.lng),
        method: String(settings.method),
        school: String(settings.school),
        calendarMethod: 'UAQ'
    });
    const payload = await fetchJson(
        `https://api.aladhan.com/v1/timings/${apiDate(parts)}?${params.toString()}`,
        fetchImpl
    );
    const data = payload && payload.data;
    if (!data || !data.timings || !PRAYER_KEYS.every(key => parseClock(data.timings[key]))) {
        throw new Error('invalid-aladhan-data');
    }
    return {
        dateKey: dateKey(parts),
        parts,
        timings: data.timings,
        timezone: validTimezone(data.meta && data.meta.timezone || settings.timezone),
        source: 'aladhan'
    };
}

async function fetchEgyptAuthorityDay(parts, settings, fetchImpl) {
    const params = new URLSearchParams({
        lat: String(settings.location.lat),
        lng: String(settings.location.lng),
        date: dateKey(parts),
        asr: settings.school === 1 ? 'hanafi' : 'shafii'
    });
    const day = await fetchJson(
        `https://mihrab-api.elghamri.se/v1/times?${params.toString()}`,
        fetchImpl
    );
    if (!day || day.authority !== 'egypt' || day.date !== dateKey(parts)
        || !['certified', 'method-only'].includes(day.status)
        || !day.clock || day.clock.zone !== 'Africa/Cairo'
        || Number(day.asrShadow) !== (settings.school === 1 ? 2 : 1)
        || (Number.isFinite(Number(day.distanceKm)) && Number(day.distanceKm) > 100)) {
        throw new Error('invalid-egypt-authority-data');
    }
    const map = {
        Fajr: 'fajr', Dhuhr: 'dhuhr', Asr: 'asr',
        Maghrib: 'maghrib', Isha: 'isha'
    };
    const timings = {};
    for (const key of PRAYER_KEYS) {
        const printed = day.times && day.times[map[key]] && day.times[map[key]].printed;
        if (!parseClock(printed)) throw new Error('missing-egypt-authority-time');
        timings[key] = printed;
    }
    return {
        dateKey: dateKey(parts),
        parts,
        timings,
        timezone: 'Africa/Cairo',
        source: 'egypt-survey-authority-table'
    };
}

async function fetchPrayerDay(parts, settings, fetchImpl) {
    const requests = [fetchAladhanDay(parts, settings, fetchImpl)];
    if (settings.method === 5) requests.push(fetchEgyptAuthorityDay(parts, settings, fetchImpl));
    const results = await Promise.allSettled(requests);
    const aladhan = results[0].status === 'fulfilled' ? results[0].value : null;
    const authority = results[1] && results[1].status === 'fulfilled' ? results[1].value : null;
    if (aladhan && authority) {
        return {
            ...aladhan,
            timings: { ...aladhan.timings, ...authority.timings },
            timezone: authority.timezone,
            source: authority.source
        };
    }
    if (aladhan || authority) return aladhan || authority;
    throw results[0].reason || new Error('prayer-times-unavailable');
}

function buildAlarms(days, settings, nowMs, sentAlarmIds) {
    const sent = new Set(Array.isArray(sentAlarmIds) ? sentAlarmIds : []);
    const alarms = [];
    for (const day of days) {
        for (const key of PRAYER_KEYS) {
            const alert = settings.alertSettings[key];
            if (!alert.enabled) continue;
            const fireAt = zonedWallTimeToMs(day.parts, day.timings[key], day.timezone);
            if (!Number.isFinite(fireAt)) continue;
            const prayerId = `${day.dateKey}_${key}`;
            // Two-minute grace matches the in-page adhan: registering or
            // refreshing just after the minute still sends this prayer.
            if (fireAt > nowMs - 2 * 60 * 1000 && !sent.has(prayerId)) {
                alarms.push({
                    id: prayerId,
                    kind: 'prayer',
                    prayerKey: key,
                    fireAt,
                    title: 'تطبيق النور — ' + PRAYER_TITLES_AR[key],
                    body: `حان الآن وقت أذان ${PRAYER_NAMES_AR[key]} — حيّ على الصلاة. دوس على الإشعار عشان تسمع الأذان.`,
                    soundEnabled: settings.soundEnabled
                });
            }
            const preMinutes = alert.preMinutes;
            if (settings.preNotify && preMinutes > 0) {
                const preAt = fireAt - preMinutes * 60000;
                const preId = `pre_${day.dateKey}_${key}_${preMinutes}`;
                if (preAt > nowMs && !sent.has(preId)) {
                    alarms.push({
                        id: preId,
                        kind: 'pre',
                        prayerKey: key,
                        fireAt: preAt,
                        title: 'تطبيق النور — ⏰ تنبيه ' + PRAYER_TITLES_AR[key],
                        body: `بعد ${preMinutes} دقيقة أذان ${PRAYER_NAMES_AR[key]} — استعد للصلاة.`,
                        soundEnabled: settings.soundEnabled
                    });
                }
            }
        }
    }
    alarms.sort((a, b) => a.fireAt - b.fireAt);
    return alarms;
}

async function generateSchedule(settingsInput, nowMs, sentAlarmIds, fetchImpl) {
    const settings = validateSettings(settingsInput);
    const doFetch = fetchImpl || ((input, init) => fetch(input, init));
    const today = datePartsInTimezone(nowMs, settings.timezone);
    const dayParts = [0, 1, 2, 3].map(offset => addDays(today, offset));
    const results = await Promise.allSettled(
        dayParts.map(parts => fetchPrayerDay(parts, settings, doFetch))
    );
    const days = results
        .filter(result => result.status === 'fulfilled')
        .map(result => result.value);
    if (!days.length) {
        const failed = results.find(result => result.status === 'rejected');
        throw failed ? failed.reason : new Error('prayer-times-unavailable');
    }
    const alarms = buildAlarms(days, settings, nowMs, sentAlarmIds);
    const lastDay = days[days.length - 1];
    const scheduleUntil = zonedWallTimeToMs(
        addDays(lastDay.parts, 1), '00:00', lastDay.timezone
    );
    return {
        settings,
        alarms,
        nextFireAt: alarms.length ? alarms[0].fireAt : null,
        scheduleUntil,
        sources: [...new Set(days.map(day => day.source))]
    };
}

export {
    PRAYER_KEYS,
    PRAYER_NAMES_AR,
    validateSettings,
    datePartsInTimezone,
    addDays,
    dateKey,
    zonedWallTimeToMs,
    buildAlarms,
    generateSchedule
};
