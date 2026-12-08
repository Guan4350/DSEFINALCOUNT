import { Firestore, fromFields } from './firestore';
import type { Env } from './types';
import quotesJson from '../../functions/weatherQuotes.json';
import iconsJson from '../../functions/weatherIcons.json';
import districtsJson from '../../functions/weatherDistricts.json';

/**
 * Cloudflare Worker weather cache refresher.
 *
 * The Worker cron runs every 5 minutes and writes weather/current with:
 *   - current HKO rhrread observation
 *   - rhrread district temperatures + 18-district rainfall
 *   - flw short forecast
 *   - fnd 9-day forecast
 *   - warnsum warnings
 *
 * The browser still reads Firestore only.
 */

interface Quote {
  text: string;
  source: string;
}

interface DistrictConfig {
  id: string;
  name: string;
  station: string;
}

interface IconMeta {
  text: string;
  category: string;
}

interface DistrictReading {
  id: string;
  name: string;
  station: string;
  temperature: number | null;
  temperatureUnit: string;
  rainfall: number | null;
  rainfallUnit: string;
}

interface ForecastDay {
  date: string;
  week: string;
  weather: string;
  wind: string;
  minTemp: number | null;
  maxTemp: number | null;
  minHumidity: number | null;
  maxHumidity: number | null;
  iconCode: number;
  psr: string;
}

interface Forecast {
  period: string;
  description: string;
  outlook: string;
  generalSituation: string;
  updateTime: string;
  days: ForecastDay[];
}

interface WeatherWarning {
  name: string;
  code: string;
  type: string;
  actionCode: string;
  issueTime: string;
  updateTime: string;
  expireTime: string;
}

interface WeatherCurrent {
  condition: string;
  conditionCode: number;
  category: string;
  temperature: number;
  temperatureUnit: string;
  temperaturePlace: string;
  humidity: number;
  humidityUnit: string;
  humidityPlace: string;
  weatherUpdateTime: string;
  iconUpdateTime?: string;
  source: 'hko-rhrread';
  lang: 'tc';
}

interface WeatherBundle extends WeatherCurrent {
  districts: DistrictReading[];
  forecast: Forecast | null;
  warnings: WeatherWarning[] | null;
  partialErrors: string[];
}

const QUOTES = quotesJson as Record<string, Quote[]>;
const ICON_MAP = iconsJson as Record<string, IconMeta>;
const DISTRICTS = districtsJson as DistrictConfig[];

const WEATHER_ENDPOINTS = {
  current: 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc',
  forecast: 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=flw&lang=tc',
  days: 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=fnd&lang=tc',
  warnings: 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=warnsum&lang=tc',
};
const WEATHER_DOC_PATH = 'weather/current';
const WEATHER_SOURCE = 'hko-rhrread';
const FETCH_TIMEOUT_MS = 10_000;
const FETCH_RETRIES = 3;
const RETRY_BASE_MS = 700;
const FALLBACK_ICON: IconMeta = { text: '天氣報告', category: 'cloudy' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function iconMeta(code: number): IconMeta {
  return ICON_MAP[String(Math.round(code))] || FALLBACK_ICON;
}

function asFiniteNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundReading(value: unknown): number | null {
  const number = asFiniteNumber(value);
  return number === null ? null : Math.round(number * 10) / 10;
}

function normalizeUnit(value: unknown, fallback: string): string {
  return String(value || fallback).trim() || fallback;
}

function normalizedPlace(value: unknown): string {
  return String(value || '').trim().replace(/區$/, '');
}

function pickReading(list: unknown, preferred = '香港天文台'): Record<string, unknown> | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const items = list.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
  return (
    items.find((item) => item.place === preferred)
    || items.find((item) => item.place === '京士柏')
    || items[0]
    || null
  );
}

function normalizeCurrent(raw: Record<string, unknown>): WeatherCurrent {
  const temperatureReading = pickReading((raw.temperature as Record<string, unknown> | undefined)?.data);
  const humidityReading = pickReading((raw.humidity as Record<string, unknown> | undefined)?.data);
  const temperature = asFiniteNumber(temperatureReading?.value);
  const humidity = asFiniteNumber(humidityReading?.value);
  if (temperature === null) throw new Error('HKO response has no usable temperature');
  if (humidity === null) throw new Error('HKO response has no usable humidity');

  const rawIcon = Array.isArray(raw.icon) ? raw.icon[0] : raw.icon;
  const iconCode = asFiniteNumber(rawIcon);
  const icon = iconMeta(iconCode ?? 0);
  let category = icon.category;
  if (temperature <= 12) category = 'cold';
  else if (temperature >= 33 && !['thunder', 'heavyRain', 'lightRain'].includes(category)) {
    category = 'hot';
  }

  return {
    condition: String(raw.weather || '').trim() || icon.text,
    conditionCode: iconCode === null ? 0 : Math.round(iconCode),
    category,
    temperature: Math.round(temperature * 10) / 10,
    temperatureUnit: normalizeUnit(temperatureReading?.unit, 'C'),
    temperaturePlace: String(temperatureReading?.place || '香港天文台'),
    humidity: Math.round(humidity),
    humidityUnit: normalizeUnit(humidityReading?.unit, 'percent'),
    humidityPlace: String(humidityReading?.place || '香港天文台'),
    weatherUpdateTime: String(raw.updateTime || '').trim() || new Date().toISOString(),
    iconUpdateTime: String(raw.iconUpdateTime || '').trim() || undefined,
    source: WEATHER_SOURCE,
    lang: 'tc',
  };
}

function normalizeDistricts(raw: Record<string, unknown>): DistrictReading[] {
  const temperatures = ((raw.temperature as Record<string, unknown> | undefined)?.data as unknown[]) || [];
  const rainfall = ((raw.rainfall as Record<string, unknown> | undefined)?.data as unknown[]) || [];
  const tempItems = temperatures.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
  const rainItems = rainfall.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
  const rainByPlace = new Map(rainItems.map((item) => [normalizedPlace(item.place), item]));

  return DISTRICTS.map((district) => {
    const temperature = tempItems.find((item) => item.place === district.station);
    const rain = rainByPlace.get(normalizedPlace(district.name));
    const rainValue = rain ? asFiniteNumber(rain.max ?? rain.value) : null;
    return {
      id: district.id,
      name: district.name,
      station: district.station,
      temperature: temperature ? roundReading(temperature.value) : null,
      temperatureUnit: normalizeUnit(temperature?.unit, 'C'),
      rainfall: rainValue === null ? null : Math.max(0, Math.round(rainValue * 10) / 10),
      rainfallUnit: normalizeUnit(rain?.unit, 'mm'),
    };
  });
}

function forecastDate(value: unknown): string {
  const raw = String(value || '').trim();
  return /^\d{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}` : raw;
}

function normalizeForecastDay(item: unknown): ForecastDay | null {
  if (!item || typeof item !== 'object') return null;
  const value = item as Record<string, unknown>;
  const iconCode = asFiniteNumber(value.ForecastIcon ?? value.forecastIcon);
  const min = value.forecastMintemp as Record<string, unknown> | undefined;
  const max = value.forecastMaxtemp as Record<string, unknown> | undefined;
  const minRh = value.forecastMinrh as Record<string, unknown> | undefined;
  const maxRh = value.forecastMaxrh as Record<string, unknown> | undefined;
  return {
    date: forecastDate(value.forecastDate),
    week: String(value.week || '').trim(),
    weather: String(value.forecastWeather || '').trim(),
    wind: String(value.forecastWind || '').trim(),
    minTemp: roundReading(min?.value),
    maxTemp: roundReading(max?.value),
    minHumidity: roundReading(minRh?.value),
    maxHumidity: roundReading(maxRh?.value),
    iconCode: iconCode === null ? 0 : Math.round(iconCode),
    psr: String(value.PSR || '').trim(),
  };
}

function normalizeForecast(flwRaw: unknown, fndRaw: unknown): Forecast | null {
  const flw = flwRaw && typeof flwRaw === 'object' ? (flwRaw as Record<string, unknown>) : {};
  const fnd = fndRaw && typeof fndRaw === 'object' ? (fndRaw as Record<string, unknown>) : {};
  const days = Array.isArray(fnd.weatherForecast)
    ? fnd.weatherForecast.map(normalizeForecastDay).filter((item): item is ForecastDay => Boolean(item))
    : [];
  const description = String(flw.forecastDesc || '').trim();
  const outlook = String(flw.outlook || '').trim();
  if (!description && !outlook && days.length === 0) return null;
  return {
    period: String(flw.forecastPeriod || '').trim(),
    description,
    outlook,
    generalSituation: String(flw.generalSituation || fnd.generalSituation || '').trim(),
    updateTime: String(flw.updateTime || fnd.updateTime || '').trim() || new Date().toISOString(),
    days,
  };
}

function normalizeWarnings(raw: unknown): WeatherWarning[] {
  if (!raw || typeof raw !== 'object') return [];
  const values = Array.isArray(raw) ? raw : Object.values(raw);
  return values
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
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

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`HKO request timeout: ${url}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url: string, retries: number, timeoutMs: number): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, timeoutMs);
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

async function fetchWeatherBundle(): Promise<WeatherBundle> {
  const [current, flw, fnd, warn] = await Promise.allSettled([
    fetchJson(WEATHER_ENDPOINTS.current, FETCH_RETRIES, FETCH_TIMEOUT_MS),
    fetchJson(WEATHER_ENDPOINTS.forecast, FETCH_RETRIES, FETCH_TIMEOUT_MS),
    fetchJson(WEATHER_ENDPOINTS.days, FETCH_RETRIES, FETCH_TIMEOUT_MS),
    fetchJson(WEATHER_ENDPOINTS.warnings, FETCH_RETRIES, FETCH_TIMEOUT_MS),
  ]);
  if (current.status !== 'fulfilled') throw current.reason;

  const partialErrors: string[] = [];
  if (flw.status === 'rejected') partialErrors.push(`flw: ${flw.reason}`);
  if (fnd.status === 'rejected') partialErrors.push(`fnd: ${fnd.reason}`);
  if (warn.status === 'rejected') partialErrors.push(`warnsum: ${warn.reason}`);

  return {
    ...normalizeCurrent(current.value as Record<string, unknown>),
    districts: normalizeDistricts(current.value as Record<string, unknown>),
    forecast:
      flw.status === 'fulfilled' || fnd.status === 'fulfilled'
        ? normalizeForecast(
            flw.status === 'fulfilled' ? flw.value : undefined,
            fnd.status === 'fulfilled' ? fnd.value : undefined,
          )
        : null,
    warnings: warn.status === 'fulfilled' ? normalizeWarnings(warn.value) : null,
    partialErrors,
  };
}

function pickQuote(category: string, previousText?: string): Quote {
  const pool = QUOTES[category] || QUOTES.cloudy || [];
  if (pool.length === 0) return { text: '', source: '' };
  const available =
    previousText && pool.length > 1
      ? pool.filter((item) => item.text !== previousText)
      : pool;
  return available[Math.floor(Math.random() * available.length)] || pool[0];
}

function buildWeatherDoc(
  weather: WeatherBundle,
  quote: Quote,
  previous: Record<string, unknown> | null,
): Record<string, unknown> {
  const now = new Date().toISOString();
  const old = previous || {};
  const forecast = weather.forecast !== null ? weather.forecast : old.forecast || null;
  const warnings = weather.warnings !== null
    ? weather.warnings
    : Array.isArray(old.warnings)
      ? old.warnings
      : [];
  const districts = weather.districts.length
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
    lastError: weather.partialErrors.join('; ').slice(0, 500),
    stale: false,
    source: WEATHER_SOURCE,
    lang: 'tc',
  };
}

function buildFailurePatch(error: unknown): Record<string, unknown> {
  return {
    lastAttemptAt: new Date().toISOString(),
    lastError: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    stale: true,
    source: WEATHER_SOURCE,
  };
}

export async function refreshWeather(env: Env): Promise<void> {
  const fs = new Firestore(env);
  const previousDoc = await fs.get(WEATHER_DOC_PATH).catch(() => null);
  const previous = previousDoc ? fromFields(previousDoc.fields || {}) : null;

  try {
    const weather = await fetchWeatherBundle();
    const quote = pickQuote(
      weather.category,
      previous && previous.category === weather.category && typeof previous.quoteText === 'string'
        ? previous.quoteText
        : undefined,
    );
    const doc = buildWeatherDoc(weather, quote, previous);
    await fs.patch(WEATHER_DOC_PATH, doc);
    console.log('[weather] ok', JSON.stringify({
      condition: weather.condition,
      temperature: weather.temperature,
      humidity: weather.humidity,
      districts: weather.districts.length,
      forecastDays: weather.forecast?.days.length || 0,
      warnings: weather.warnings?.length ?? 'retained',
      partialErrors: weather.partialErrors,
      quoteSource: quote.source,
    }));
  } catch (error) {
    const patch = buildFailurePatch(error);
    await fs.patch(WEATHER_DOC_PATH, patch).catch((writeError) => {
      console.error('[weather] failed to persist error state', String(writeError));
    });
    console.error('[weather] failed; previous cache retained', patch.lastError, {
      hadPreviousCache: Boolean(previous && previous.fetchedAt),
    });
  }
}
