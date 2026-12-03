/**
 * Ventana operativa diaria del visor de consumo: 09:00 Europe/Madrid.
 *
 * Es una ventana propia de la aplicación, NO el reinicio oficial de cuota de
 * Firestore (Google la renueva alrededor de medianoche del Pacífico). Se usa
 * únicamente para el contador estimado de lecturas de esta aplicación.
 *
 * El cálculo se apoya en Intl.DateTimeFormat con zona horaria IANA, por lo que
 * respeta UTC+1 (invierno) y UTC+2 (verano) sin offsets fijos.
 */

export const READ_USAGE_TIME_ZONE = 'Europe/Madrid';
export const READ_USAGE_RESET_HOUR = 9;

export interface MadridDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export const getMadridParts = (date: Date = new Date()): MadridDateParts => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: READ_USAGE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || '0');
  let hour = get('hour');
  if (hour === 24) hour = 0;
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour,
    minute: get('minute'),
    second: get('second'),
  };
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Clave YYYY-MM-DD del día operativo (empieza a las 09:00 en Madrid). */
export const getReadUsageDayKey = (date: Date = new Date()): string => {
  const p = getMadridParts(date);
  const beforeReset = p.hour < READ_USAGE_RESET_HOUR;
  const base = new Date(Date.UTC(p.year, p.month - 1, p.day));
  if (beforeReset) base.setUTCDate(base.getUTCDate() - 1);
  return `${base.getUTCFullYear()}-${pad2(base.getUTCMonth() + 1)}-${pad2(base.getUTCDate())}`;
};

/**
 * Inicio de la ventana operativa en UTC. Se calcula probando los dos offsets
 * posibles de Madrid (UTC+1 y UTC+2) y verificando el instante resultante, de
 * modo que el cambio de hora no desplaza el inicio de las 09:00.
 */
export const getReadUsageWindowStart = (date: Date = new Date()): Date => {
  const key = getReadUsageDayKey(date);
  const [year, month, day] = key.split('-').map(Number);
  const target = { year, month, day, hour: READ_USAGE_RESET_HOUR, minute: 0 };

  for (const offsetHours of [1, 2]) {
    const candidate = new Date(Date.UTC(year, month - 1, day, READ_USAGE_RESET_HOUR - offsetHours, 0, 0, 0));
    const p = getMadridParts(candidate);
    if (
      p.year === target.year &&
      p.month === target.month &&
      p.day === target.day &&
      p.hour === target.hour &&
      p.minute === 0
    ) {
      return candidate;
    }
  }
  // Fallback defensivo: no debería alcanzarse con una zona IANA válida.
  return new Date(Date.UTC(year, month - 1, day, READ_USAGE_RESET_HOUR - 1, 0, 0, 0));
};

export const getReadUsageWindow = (
  date: Date = new Date()
): { dayKey: string; start: Date; end: Date } => {
  const start = getReadUsageWindowStart(date);
  const nextDay = new Date(start.getTime() + 26 * 60 * 60 * 1000);
  const end = getReadUsageWindowStart(nextDay);
  return { dayKey: getReadUsageDayKey(date), start, end };
};

export const formatMadridDateTime = (date: Date): string => {
  const p = getMadridParts(date);
  return `${pad2(p.day)}/${pad2(p.month)}/${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`;
};
