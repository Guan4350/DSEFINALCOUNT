'use strict';

/**
 * Pure HKO weather cache logic.
 *
 * Shared by the optional Cloud Function and the manual GitHub Actions
 * fallback. The Cloudflare Worker has a TypeScript port of the same shape for
 * the 5-minute cron path.
 */

const QUOTES = require('./weatherQuotes.json');
const ICON_MAP = require('./weatherIcons.json');
const DISTRICTS = require('./weatherDistricts.json');

const WEATHER_ENDPOINTS = {
  current:
    'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc',
  forecast:
    'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=flw&lang=tc',
  days:
    'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=fnd&lang=tc',
  warnings:
    'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=tc',
};
const WEATHER_URL = WEATHER_ENDPOINTS.current;
const WEATHER_DOC_PATH = 'weather/current';
const WEATHER_SOURCE = 'hko-rhrread';
const FETCH_TIMEOUT_MS = 10_000;
const FETCH_RETRIES = 3;
const RETRY_BASE_MS = 700;

const FALLBACK_ICON = { text: '天氣報告', category: 'cloudy' };
const WEATHER_CATEGORIES = Object.keys(QUOTES);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function iconMeta(code) {
  return ICON_MAP[String(Number(code))] || FALLBACK_ICON;
}

function asFiniteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundReading(value) {
  const number = asFiniteNumber(value);
  return number === null ? null : Math.round(number * 10) / 10;
}

function pickReading(list, preferred = '香港天文台') {
  if (!Array.isArray(list) || list.length === 0) return null;
  return (
    list.find((item) => item && item.place === preferred)
    || list.find((item) => item && item.place === '京士柏')
    || list[0]
  );
}

function normalizeUnit(value, fallback) {
  return String(value || fallback || '').trim() || fallback;
}

function normalizedPlace(value) {
  return String(value || '').trim().replace(/區$/, '');
}

function normalizeWeather(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('HKO response is not a JSON object');
  }

  const temperatureReading = pickReading(raw.temperature && raw.temperature.data);
  const humidityReading = pickReading(raw.humidity && raw.humidity.data);
  const temperature = asFiniteNumber(temperatureReading && temperatureReading.value);
  const humidity = asFiniteNumber(humidityReading && humidityReading.value);

  if (temperature === null) throw new Error('HKO response has no usable temperature');
  if (humidity === null) throw new Error('HKO response has no usable humidity');

  const rawIcon = Array.isArray(raw.icon) ? raw.icon[0] : raw.icon;
  const iconCode = asFiniteNumber(rawIcon);
  const icon = iconMeta(iconCode);
  let category = icon.category;

  // The icon describes the sky, while the quote groups also include
  // temperature bands. Keep thunder/rain as the stronger signal.
  if (temperature <= 12) category = 'cold';
  else if (temperature >= 33 && !['thunder', 'heavyRain', 'lightRain'].includes(category)) {
    category = 'hot';
  }

  const weatherUpdateTime = String(raw.updateTime || '').trim() || new Date().toISOString();
  const officialText = String(raw.weather || '').trim();

  return {
    // rhrread currently exposes the icon code only; use the official HKO
    // caption unless a future response includes a weather text field.
    condition: officialText || icon.text,
    conditionCode: iconCode === null ? 0 : Math.round(iconCode),
    category,
    temperature: Math.round(temperature * 10) / 10,
    temperatureUnit: normalizeUnit(temperatureReading.unit, 'C'),
    temperaturePlace: String(temperatureReading.place || '香港天文台'),
    humidity: Math.round(humidity),
    humidityUnit: normalizeUnit(humidityReading.unit, 'percent'),
    humidityPlace: String(humidityReading.place || '香港天文台'),
    weatherUpdateTime,
    iconUpdateTime: String(raw.iconUpdateTime || '').trim() || undefined,
    source: WEATHER_SOURCE,
    lang: 'tc',
  };
}

function normalizeDistricts(raw) {
  const temperatures = Array.isArray(raw && raw.temperature && raw.temperature.data)
    ? raw.temperature.data
    : [];
  const rainfall = Array.isArray(raw && raw.rainfall && raw.rainfall.data)
    ? raw.rainfall.data
    : [];
  const rainByPlace = new Map(
    rainfall.map((item) => [normalizedPlace(item && item.place), item]),
  );

  return DISTRICTS.map((district) => {
    const temperature = temperatures.find((item) => item && item.place === district.station);
    const rain = rainByPlace.get(normalizedPlace(district.name));
    const rainValue = rain ? asFiniteNumber(rain.max ?? rain.value) : null;
    return {
      id: district.id,
      name: district.name,
      station: district.station,
      temperature: temperature ? roundReading(temperature.value) : null,
      temperatureUnit: normalizeUnit(temperature && temperature.unit, 'C'),
      rainfall: rainValue === null ? null : Math.max(0, Math.round(rainValue * 10) / 10),
      rainfallUnit: normalizeUnit(rain && rain.unit, 'mm'),
    };
  });
}

function forecastDate(value) {
  const raw = String(value || '').trim();
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  return raw;
}

function normalizeForecastDay(item) {
  if (!item || typeof item !== 'object') return null;
  const iconCode = asFiniteNumber(item.ForecastIcon ?? item.forecastIcon);
  return {
    date: forecastDate(item.forecastDate),
    week: String(item.week || '').trim(),
    weather: String(item.forecastWeather || '').trim(),
    wind: String(item.forecastWind || '').trim(),
    minTemp: roundReading(item.forecastMintemp && item.forecastMintemp.value),
    maxTemp: roundReading(item.forecastMaxtemp && item.forecastMaxtemp.value),
    minHumidity: roundReading(item.forecastMinrh && item.forecastMinrh.value),
    maxHumidity: roundReading(item.forecastMaxrh && item.forecastMaxrh.value),
    iconCode: iconCode === null ? 0 : Math.round(iconCode),
    psr: String(item.PSR || '').trim(),
  };
}

function normalizeForecast(flwRaw, fndRaw) {
  const flw = flwRaw && typeof flwRaw === 'object' ? flwRaw : {};
  const fnd = fndRaw && typeof fndRaw === 'object' ? fndRaw : {};
  const days = Array.isArray(fnd.weatherForecast)
    ? fnd.weatherForecast.map(normalizeForecastDay).filter(Boolean)
    : [];
  const description = String(flw.forecastDesc || '').trim();
  const outlook = String(flw.outlook || '').trim();

  if (!description && !outlook && days.length === 0) return null;

  return {
    period: String(flw.forecastPeriod || '').trim(),
    description,
    outlook,
    generalSituation: String(flw.generalSituation || fnd.generalSituation || '').trim(),
    updateTime:
      String(flw.updateTime || fnd.updateTime || '').trim() || new Date().toISOString(),
    days,
  };
}

function normalizeWarnings(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const values = Array.isArray(raw) ? raw : Object.values(raw);
  return values
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      name: String(item.name || '').trim(),
      code: String(item.code || '').trim(),
      type: String(item.type || '').trim(),
      actionCode: String(item.actionCode || '').trim(),
      issueTime: String(item.issueTime || '').trim(),
      updateTime: String(item.updateTime || '').trim(),
      expireTime: String(item.expireTime || '').trim(),
    }))
    .filter((item) => {
      if (!item.name && !item.code) return false;
      return !['CANCELLED', 'EXPIRED'].includes(item.actionCode.toUpperCase());
    });
}

async function fetchWithTimeout(url, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'DSEFinalCountWeather/1.1 (+https://guan4350.github.io/DSEFINALCOUNT/)',
      },
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`HKO request timeout: ${url}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, fetchImpl, retries, timeoutMs) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, fetchImpl, timeoutMs);
      if (!response.ok) throw new Error(`HKO HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
  throw new Error(
    `HKO fetch failed after ${retries} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/**
 * Fetch rhrread + flw + fnd + warnsum. rhrread is mandatory; the other three
 * are allowed to fail so an old forecast/warning section can be retained by
 * the writer instead of blanking the whole card.
 */
async function fetchWeatherSnapshot(options = {}) {
  const endpoints = { ...WEATHER_ENDPOINTS, ...(options.urls || {}) };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const retries = Number.isInteger(options.retries) ? options.retries : FETCH_RETRIES;
  const timeoutMs = options.timeoutMs || FETCH_TIMEOUT_MS;

  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');

  const [current, flw, fnd, warn] = await Promise.allSettled([
    fetchJson(endpoints.current, fetchImpl, retries, timeoutMs),
    fetchJson(endpoints.forecast, fetchImpl, retries, timeoutMs),
    fetchJson(endpoints.days, fetchImpl, retries, timeoutMs),
    fetchJson(endpoints.warnings, fetchImpl, retries, timeoutMs),
  ]);

  if (current.status !== 'fulfilled') throw current.reason;

  const partialErrors = [];
  if (flw.status === 'rejected') partialErrors.push(`flw: ${flw.reason.message || flw.reason}`);
  if (fnd.status === 'rejected') partialErrors.push(`fnd: ${fnd.reason.message || fnd.reason}`);
  if (warn.status === 'rejected') partialErrors.push(`warnsum: ${warn.reason.message || warn.reason}`);

  const forecast =
    flw.status === 'fulfilled' || fnd.status === 'fulfilled'
      ? normalizeForecast(
          flw.status === 'fulfilled' ? flw.value : undefined,
          fnd.status === 'fulfilled' ? fnd.value : undefined,
        )
      : null;

  return {
    ...normalizeWeather(current.value),
    districts: normalizeDistricts(current.value),
    forecast,
    warnings: warn.status === 'fulfilled' ? normalizeWarnings(warn.value) : null,
    partialErrors,
  };
}

function pickQuote(category, previousText) {
  const pool = QUOTES[category] || QUOTES.cloudy || [];
  if (pool.length === 0) return { text: '', source: '' };
  const available =
    previousText && pool.length > 1
      ? pool.filter((quote) => quote.text !== previousText)
      : pool;
  const quote = available[Math.floor(Math.random() * available.length)] || pool[0];
  return { text: quote.text, source: quote.source };
}

function buildWeatherDoc(weather, quote, previous) {
  const now = new Date().toISOString();
  const old = previous && typeof previous === 'object' ? previous : {};
  const forecast = weather.forecast !== null ? weather.forecast : old.forecast || null;
  const warnings = weather.warnings !== null
    ? weather.warnings
    : Array.isArray(old.warnings)
      ? old.warnings
      : [];
  const districts = weather.districts && weather.districts.length
    ? weather.districts
    : Array.isArray(old.districts)
      ? old.districts
      : [];

  return {
    condition: weather.condition,
    conditionCode: weather.conditionCode,
    category: weather.category,
    temperature: weather.temperature,
    temperatureUnit: weather.temperatureUnit,
    temperaturePlace: weather.temperaturePlace,
    humidity: weather.humidity,
    humidityUnit: weather.humidityUnit,
    humidityPlace: weather.humidityPlace,
    quoteText: quote.text,
    quoteSource: quote.source,
    weatherUpdateTime: weather.weatherUpdateTime,
    iconUpdateTime: weather.iconUpdateTime || '',
    forecast,
    warnings,
    districts,
    fetchedAt: now,
    lastAttemptAt: now,
    lastError: (weather.partialErrors || []).join('; ').slice(0, 500),
    stale: false,
    source: WEATHER_SOURCE,
    lang: 'tc',
  };
}

function buildFailurePatch(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    lastAttemptAt: new Date().toISOString(),
    lastError: message.slice(0, 500),
    stale: true,
    source: WEATHER_SOURCE,
  };
}

module.exports = {
  WEATHER_URL,
  WEATHER_ENDPOINTS,
  WEATHER_DOC_PATH,
  WEATHER_SOURCE,
  WEATHER_CATEGORIES,
  ICON_MAP,
  DISTRICTS,
  normalizeWeather,
  normalizeDistricts,
  normalizeForecast,
  normalizeWarnings,
  fetchWeatherSnapshot,
  pickQuote,
  buildWeatherDoc,
  buildFailurePatch,
  iconMeta,
};
