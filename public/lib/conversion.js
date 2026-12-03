/**
 * Lógica de conversión de extractos (copiada de apps-script/Codigo.gs, sección "Lógica pura").
 * Funciona igual en Node (require) y en el navegador (<script>), sin dependencias.
 */
'use strict';
// Encabezados habituales, para cuando las columnas del perfil no encuentran movimientos
// (por ejemplo, el banco cambió el formato de su exportación).
const PERFIL_AUTOMATICO = {
  // Encabezados en español y en inglés
  nombre: 'detección automática', filaEncabezado: 0, fecha: 'fecha|date',
  concepto: 'concepto|descripcion|detalle|movimiento|description|details|detail|narrative|memo|concept|payee',
  cpbte: 'comprobante|cpbte|referencia|nro|reference|ref|check|cheque',
  debito: 'debito|debe|egreso|debit|withdrawal|paid out|money out',
  credito: 'credito|haber|ingreso|credit|deposit|paid in|money in',
  importe: 'importe|monto|amount', invertir: false
};

function convertirExtracto(filas, cuitPropio, perfil) {
  // La exportación de cobros de Mercado Pago se reconoce sola, elija el banco que se elija
  if (esMercadoPago_(filas)) return convertirMercadoPago(filas, cuitPropio);
  if (esPagoNube_(filas)) return convertirPagoNube(filas);
  try {
    return convertirConPerfil_(filas, cuitPropio, perfil);
  } catch (e) {
    let r;
    try { r = convertirConPerfil_(filas, cuitPropio, PERFIL_AUTOMATICO); } catch (e2) { throw e; }
    r.avisos = ['Las columnas del perfil "' + perfil.nombre + '" no coincidieron con este archivo; ' +
      'se detectaron los encabezados automáticamente. Revisá el resultado.'];
    return r;
  }
}

function convertirConPerfil_(filas, cuitPropio, perfil) {
  const enc = resolverColumnas(filas, perfil);
  if (!enc) {
    throw new Error('No encontré en el extracto las columnas del perfil "' + perfil.nombre +
      '". Revisá que elegiste el banco correcto o ajustá la fila de ese banco en la hoja "Bancos".');
  }

  const base = [];
  const orden = ordenDeFechas(filas.slice(enc.inicio).map(f => f[enc.fecha]));
  for (let r = enc.inicio; r < filas.length; r++) {
    const f = filas[r];
    const fecha = convertirFecha(f[enc.fecha], orden);
    if (!fecha) continue; // filas vacías, encabezados, separadores o totales
    const concepto = limpiar(enc.concepto.map(c => texto(f[c])).filter(Boolean).join(' '));
    const cpbte = enc.cpbte >= 0 ? texto(f[enc.cpbte]) : '';
    let importe;
    if (enc.debito >= 0 && enc.credito >= 0) {
      importe = Math.abs(numero(f[enc.credito])) - Math.abs(numero(f[enc.debito]));
    } else {
      importe = numero(f[enc.importe]) * (perfil.invertir ? -1 : 1);
    }
    importe = redondear_(importe);
    if (!concepto && importe === 0) continue;
    base.push({ fecha, concepto, cpbte, importe });
  }
  if (!base.length) {
    throw new Error('No encontré movimientos con el perfil "' + perfil.nombre +
      '". Revisá las columnas de ese banco en la hoja "Bancos".');
  }
  return armarResultado(base, cuitPropio);
}

/* ---------------------------------------------------------------------
 * Mercado Pago: exportación de cobros ("Export collection"), con encabezados como
 * "Fecha de liquidación del dinero (date_released)".
 *   - Fecha: fecha de liquidación del dinero.
 *   - Importe: valor del producto (bruto).
 *   - Etiqueta: e-mail y documento de la contraparte; el CUIT/CUIL va como contacto.
 *   - Al último día de cada mes, una línea con la suma de los descuentos: tarifa de
 *     Mercado Pago, comisión de plataforma de terceros, costo de envío y descuento a la contraparte,
 *     más lo que falte para llegar al monto recibido (impuestos o retenciones).
 * --------------------------------------------------------------------- */
const MP_DESCUENTOS = ['mercadopago_fee', 'marketplace_fee', 'shipping_cost', 'coupon_fee'];

function columnaMp_(enc, clave) {
  return enc.findIndex(h => String(h).toLowerCase().indexOf('(' + clave + ')') >= 0);
}

function esMercadoPago_(filas) {
  for (let r = 0; r < Math.min(filas.length, 10); r++) {
    if (columnaMp_(filas[r] || [], 'date_released') >= 0) return true;
  }
  return false;
}

function convertirMercadoPago(filas, cuitPropio) {
  let fe = 0;
  while (fe < filas.length && columnaMp_(filas[fe] || [], 'date_released') < 0) fe++;
  const enc = filas[fe];
  const c = {};
  ['date_released', 'counterpart_email', 'counterpart_name', 'buyer_document', 'status',
    'transaction_amount', 'net_received_amount', 'amount_refunded'].concat(MP_DESCUENTOS)
    .forEach(k => { c[k] = columnaMp_(enc, k); });
  if (c.transaction_amount < 0) throw new Error('Falta la columna "Valor del producto (transaction_amount)" en la exportación de Mercado Pago');

  const val = (f, k) => (c[k] >= 0 ? f[c[k]] : '');
  const base = [];
  const meses = {};
  const avisos = [];
  let omitidas = 0, sinFecha = 0, diferencia = 0, devueltas = 0;
  for (let r = fe + 1; r < filas.length; r++) {
    const f = filas[r] || [];
    if (!f.some(v => texto(v) !== '')) continue;
    const estado = normalizar(texto(val(f, 'status')));
    if (estado && estado !== 'approved') { omitidas++; continue; }
    const fecha = convertirFecha(val(f, 'date_released'));
    if (!fecha) { sinFecha++; continue; }
    const bruto = redondear_(numero(val(f, 'transaction_amount')));
    const doc = limpiar(texto(val(f, 'buyer_document')));
    const quien = texto(val(f, 'counterpart_email')) || texto(val(f, 'counterpart_name'));
    base.push({ fecha, concepto: limpiar(quien + (doc ? ' ' + doc : '')), cpbte: '', importe: bruto });

    let desc = 0;
    MP_DESCUENTOS.forEach(k => { desc -= Math.abs(numero(val(f, k))); });
    // Lo que Mercado Pago descontó además de esas columnas (impuestos, retenciones):
    // va en la misma línea de fin de mes, para que el total coincida con lo acreditado
    if (c.net_received_amount >= 0 && texto(val(f, 'net_received_amount')) !== '') {
      const otros = redondear_(numero(val(f, 'net_received_amount')) - (bruto + desc));
      diferencia += otros;
      desc += otros;
    }
    const clave = fecha.y + '-' + dos(fecha.m);
    meses[clave] = redondear_((meses[clave] || 0) + desc);
    if (Math.abs(numero(val(f, 'amount_refunded'))) > 0) devueltas++;
  }
  if (!base.length) throw new Error('No encontré cobros aprobados con fecha de liquidación en la exportación de Mercado Pago');

  Object.keys(meses).sort().forEach(k => {
    if (!meses[k]) return;
    const y = +k.slice(0, 4), m = +k.slice(5, 7);
    const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
    base.push({ fecha: { y, m, d: ultimo }, concepto: 'Descuentos Mercado Pago ' + dos(m) + '/' + y, cpbte: '', importe: meses[k] });
  });

  diferencia = redondear_(diferencia);
  if (Math.abs(diferencia) >= 0.01) {
    avisos.push('La línea de descuentos de fin de mes incluye ' + Math.abs(diferencia).toFixed(2) +
      ' que Mercado Pago descontó fuera de las columnas de tarifas (impuestos o retenciones), así el total coincide con el monto recibido');
  }
  if (omitidas) avisos.push(omitidas + ' operación(es) no aprobadas se omitieron');
  if (sinFecha) avisos.push(sinFecha + ' operación(es) sin fecha de liquidación se omitieron');
  if (devueltas) avisos.push(devueltas + ' operación(es) tienen montos devueltos: revisarlas');

  const res = armarResultado(base, cuitPropio);
  res.avisos = avisos;
  return res;
}

/* ---------------------------------------------------------------------
 * Pago Nube (Tienda Nube): exportación .csv con Cliente, Descripción, Fecha de creación,
 * Monto de la venta, Tasa Pago Nube, Costo de cuotas Pago Nube, Impuestos - SIRTAC...
 *   - Una línea por fila: fecha de creación (sin hora), monto de la venta, y el cliente como
 *     etiqueta y contacto. Sin cliente (retiros), la etiqueta es la descripción.
 *   - Al final, con la última fecha del extracto, tres líneas con la suma de Tasa Pago Nube,
 *     Costo de cuotas Pago Nube e Impuestos - SIRTAC.
 *   - Estado de cuenta sugerido con el prefijo "TN".
 * --------------------------------------------------------------------- */
const PN_TOTALES = ['Tasa Pago Nube', 'Costo de cuotas Pago Nube', 'Impuestos - SIRTAC'];

function columnaPn_(enc, nombre) {
  const n = normalizar(nombre);
  return enc.findIndex(h => normalizar(texto(h)) === n);
}

function esPagoNube_(filas) {
  for (let r = 0; r < Math.min(filas.length, 10); r++) {
    const f = filas[r] || [];
    if (columnaPn_(f, 'Tasa Pago Nube') >= 0 && columnaPn_(f, 'Monto de la venta') >= 0) return true;
  }
  return false;
}

function convertirPagoNube(filas) {
  let fe = 0;
  while (fe < filas.length && columnaPn_(filas[fe] || [], 'Tasa Pago Nube') < 0) fe++;
  const enc = filas[fe];
  const c = {
    cliente: columnaPn_(enc, 'Cliente'), desc: columnaPn_(enc, 'Descripción'),
    fecha: columnaPn_(enc, 'Fecha de creación'), monto: columnaPn_(enc, 'Monto de la venta')
  };
  if (c.fecha < 0 || c.monto < 0) throw new Error('Faltan las columnas "Fecha de creación" o "Monto de la venta" en el extracto de Pago Nube');
  const cols = PN_TOTALES.map(t => columnaPn_(enc, t));
  const sumas = PN_TOTALES.map(() => 0);
  const avisos = [];
  PN_TOTALES.forEach((t, i) => { if (cols[i] < 0) avisos.push('No está la columna "' + t + '"'); });

  const base = [];
  let ultima = null, sinFecha = 0;
  for (let r = fe + 1; r < filas.length; r++) {
    const f = filas[r] || [];
    if (!f.some(v => texto(v) !== '')) continue;
    const fecha = convertirFecha(f[c.fecha]);
    if (!fecha) { sinFecha++; continue; }
    const cliente = c.cliente >= 0 ? limpiar(texto(f[c.cliente])) : '';
    const etiqueta = cliente || (c.desc >= 0 ? limpiar(texto(f[c.desc])) : '') || 'Movimiento';
    base.push({ fecha, concepto: etiqueta, cpbte: '', importe: redondear_(numero(f[c.monto])), contacto: cliente });
    cols.forEach((col, i) => { if (col >= 0) sumas[i] += numero(f[col]); });
    if (!ultima || serialExcel(fecha.y, fecha.m, fecha.d) > serialExcel(ultima.y, ultima.m, ultima.d)) ultima = fecha;
  }
  if (!base.length) throw new Error('No encontré movimientos en el extracto de Pago Nube');

  PN_TOTALES.forEach((t, i) => {
    const total = redondear_(sumas[i]);
    if (cols[i] >= 0 && total) base.push({ fecha: ultima, concepto: t, cpbte: '', importe: total, contacto: '' });
  });
  if (sinFecha) avisos.push(sinFecha + ' fila(s) sin fecha de creación se omitieron');

  const res = armarResultado(base, '');
  res.estadoSugerido = 'TN ' + res.estadoSugerido;
  res.contactoNombre = true; // el contacto es el nombre del cliente, no un CUIT
  res.avisos = avisos;
  return res;
}

/** base: [{ fecha:{y,m,d}, concepto, cpbte, importe, contacto? }]. cuitsIgnorar: CUIT(s) a no usar, separados por coma. */
function armarResultado(base, cuitsIgnorar) {
  const movs = [];
  let ingresos = 0, egresos = 0, min = null, max = null, conCuit = 0;
  for (const b of base) {
    // contacto: si el lector ya lo trae (por ejemplo, el nombre del cliente), se usa ese
    const cuit = b.contacto !== undefined ? b.contacto : extraerCuit(b.concepto, cuitsIgnorar);
    if (cuit) conCuit++;
    if (b.importe >= 0) ingresos += b.importe; else egresos += b.importe;
    const serial = serialExcel(b.fecha.y, b.fecha.m, b.fecha.d);
    if (min === null || serial < min.serial) min = { serial, f: b.fecha };
    if (max === null || serial > max.serial) max = { serial, f: b.fecha };
    movs.push({
      serial,
      fecha: fechaTexto(b.fecha),
      importe: b.importe,
      etiqueta: limpiar(b.concepto + ' ' + (b.cpbte || '')),
      cuit
    });
  }
  return {
    movs, conCuit,
    ingresos: redondear_(ingresos), egresos: redondear_(egresos),
    desde: fechaTexto(min.f), hasta: fechaTexto(max.f),
    estadoSugerido: estadoDeCuenta(min.f, max.f)
  };
}

/* ---------------------------------------------------------------------
 * Extractos en PDF. lineas: [{ p: página, x: x del primer texto, t: texto, cells: [[x, texto], ...] }]
 * --------------------------------------------------------------------- */

function convertirPdf(lineas, cuitPropio, banco) {
  const lector = lectorPdf(banco);
  if (!lector) {
    throw new Error('Todavía no hay lector de PDF para "' + banco + '". Usá el Excel/CSV del banco ' +
      'o pasá un PDF de ejemplo para agregarlo.');
  }
  const r = lector(lineas);
  if (!r.movs.length) {
    throw new Error('No encontré movimientos en el PDF. ¿Es un resumen de ' + banco + '?');
  }
  const res = armarResultado(r.movs, [cuitPropio, r.titular].filter(Boolean).join(','));
  res.titular = r.titular;
  res.avisos = r.avisos;
  res.saldosOk = r.avisos.length === 0 && r.saldoVerificado;
  return res;
}

function lectorPdf(banco) {
  const n = normalizar(banco);
  if (n.indexOf('ciudad') >= 0) return leerPdfCiudad;
  if (n.indexOf('provincia') >= 0) return leerPdfProvincia;
  return null;
}

const CUITS_BANCOS = ['30999032083', '33999242109']; // Banco Ciudad, Banco Provincia

function cuitDeTexto_(t, re) {
  const m = t.match(re);
  if (!m) return '';
  const c = m[1].replace(/-/g, '');
  return esCuitValido(c) && CUITS_BANCOS.indexOf(c) < 0 ? c : '';
}

/**
 * Banco Ciudad (resumen de cuenta PDF). Línea típica:
 * 02-OCT-2026 TRANSFERENCIA 661.440,00 21916.166,33 27948996516 MORENO
 * El signo sale de la variación del saldo (débito y crédito están en columnas distintas).
 */
function leerPdfCiudad(lineas) {
  const MESES = { ENE: 1, FEB: 2, MAR: 3, ABR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12 };
  const NUM = '(-?\\d[\\d.]*,\\d{2})';
  const reMov = new RegExp('(?:^|[^\\d])(\\d{2})-([A-Z]{3})-(\\d{4})\\s+(.+?)\\s+' + NUM + '\\s+' + NUM + '(?:\\s+(.*))?$');
  const reSaldoAnt = new RegExp('SALDO ANTERIOR\\s+' + NUM);
  const reSaldoFin = new RegExp('SALDO AL\\s+\\d{2}/\\d{2}/\\d{4}\\s+' + NUM);
  const movs = [], avisos = [];
  let titular = '', prev = null, saldoFinal = null;
  for (const l of lineas) {
    const t = limpiar(l.t);
    if (!titular) titular = cuitDeTexto_(t, /CUIL\/CUIT\/CDI\s+(\d{2}-?\d{8}-?\d)/);
    if (prev === null && !movs.length) {
      const ms = t.match(reSaldoAnt);
      if (ms) { prev = numero(ms[1]); continue; }
    }
    const mf = t.match(reSaldoFin);
    if (mf) { saldoFinal = numero(mf[1]); continue; }
    const m = t.match(reMov);
    if (!m || !MESES[m[2]]) continue;
    const fecha = { y: Number(m[3]), m: MESES[m[2]], d: Number(m[1]) };
    const monto = Math.abs(numero(m[5]));
    const saldo = numero(m[6]);
    let importe = -monto;
    if (prev !== null) {
      const dif = redondear_(saldo - prev);
      if (Math.abs(Math.abs(dif) - monto) < 0.005) importe = dif;
      else avisos.push('No cierra el saldo en "' + t + '"');
    } else {
      avisos.push('Sin saldo anterior: revisar el signo de "' + t + '"');
    }
    prev = saldo;
    // Como la macro FormatoCiudad: descripción del movimiento (sin espacios) + " " + concepto
    const desc = (m[7] || '').replace(/\s+/g, '');
    movs.push({ fecha, concepto: limpiar(desc + ' ' + m[4]), cpbte: '', importe });
  }
  if (saldoFinal !== null && prev !== null && Math.abs(saldoFinal - prev) > 0.005) {
    avisos.push('El saldo final del resumen (' + saldoFinal + ') no coincide con el último movimiento (' + prev + ').');
  }
  return { movs, titular, avisos, saldoVerificado: prev !== null };
}

/**
 * Banco Provincia (extracto de cuenta informativo PDF). Línea típica:
 * 02/09/2026 TRANSF A MAXICONSUMO SA (30663005843) FAC FAC -463144.16 02-09 61147293.81
 * seguida a veces de una segunda línea de concepto ("00244777"). El importe trae signo.
 */
function leerPdfProvincia(lineas) {
  const NUM = '(-?\\d[\\d.,]*[.,]\\d{2})';
  const reMov = new RegExp('^(\\d{2}/\\d{2}/\\d{4})\\s+(.*?)\\s+' + NUM + '\\s+(\\d{2}-\\d{2})\\s+' + NUM + '$');
  const reSaldoAnt = new RegExp('^(\\d{2}/\\d{2}/\\d{4})\\s+SALDO ANTERIOR\\s+' + NUM + '$');
  const movs = [], avisos = [];
  let titular = '', prev = null, ult = null, pagina = -1, xConcepto = null;
  for (const l of lineas) {
    const t = limpiar(l.t);
    if (!titular) titular = cuitDeTexto_(t, /CUIT\s+(\d{2}-?\d{8}-?\d)\b/);
    if (l.p !== pagina) { pagina = l.p; ult = null; }
    const ms = t.match(reSaldoAnt);
    if (ms) { prev = numero(ms[2]); ult = null; continue; }
    const m = t.match(reMov);
    if (m) {
      const fecha = convertirFecha(m[1]);
      const importe = redondear_(numero(m[3]));
      const saldo = numero(m[5]);
      if (prev !== null && Math.abs(redondear_(prev + importe) - saldo) > 0.005) {
        avisos.push('No cierra el saldo en "' + t + '"');
      }
      prev = saldo;
      ult = { fecha, concepto: m[2], cpbte: '', importe };
      movs.push(ult);
      xConcepto = l.cells && l.cells[1] ? l.cells[1][0] : null;
      continue;
    }
    // Segunda línea del concepto: misma columna que el concepto, sin fecha ni importes
    if (ult && xConcepto !== null && Math.abs(l.x - xConcepto) < 6 &&
        !/^\d{2}\/\d{2}\/\d{4}/.test(t) && !/-?\d+\.\d{2}\s+\d{2}-\d{2}/.test(t)) {
      ult.concepto += ' ' + t;
      continue;
    }
    if (/^\d{2}\/\d{2}\/\d{4}\s/.test(t)) avisos.push('Línea no reconocida: "' + t + '"');
    ult = null;
  }
  return { movs, titular, avisos, saldoVerificado: prev !== null };
}

/**
 * Traduce el perfil a índices de columna. Cada campo es una letra (A, B, AA) o nombres de
 * encabezado separados por "|". Concepto admite varias partes unidas con "+".
 * Devuelve { inicio, fecha, concepto:[...], cpbte, debito, credito, importe } o null.
 */
function resolverColumnas(filas, perfil) {
  const campos = ['fecha', 'debito', 'credito', 'importe', 'cpbte', 'concepto'];
  const specs = {};
  campos.forEach(c => {
    const partes = String(perfil[c] || '').split('+').map(s => s.trim()).filter(Boolean);
    specs[c] = partes.map(p => /^[A-Z]{1,2}$/.test(p)
      ? { col: letraAColumna(p) }
      : { alias: p.split('|').map(a => normalizar(a)).filter(Boolean) });
  });
  const porNombre = campos.some(c => specs[c].some(s => s.alias));

  const intentar = filaEnc => {
    const usadas = {};
    const out = { fecha: -1, debito: -1, credito: -1, importe: -1, cpbte: -1, concepto: [] };
    for (const c of campos) {
      for (const s of specs[c]) {
        let idx = -1;
        if (s.col !== undefined) idx = s.col;
        else if (filaEnc >= 0) {
          const fila = filas[filaEnc] || [];
          for (const a of s.alias) {
            idx = fila.findIndex((v, i) => !usadas[i] && normalizar(texto(v)).indexOf(a) >= 0);
            if (idx >= 0) break;
          }
        }
        if (idx < 0) continue;
        usadas[idx] = true;
        if (c === 'concepto') out.concepto.push(idx); else if (out[c] < 0) out[c] = idx;
      }
    }
    const tieneImporte = (out.debito >= 0 && out.credito >= 0) || out.importe >= 0;
    return out.fecha >= 0 && out.concepto.length && tieneImporte ? out : null;
  };

  if (porNombre) {
    for (let r = 0; r < Math.min(filas.length, 60); r++) {
      const out = intentar(r);
      if (out) { out.inicio = r + 1; return out; }
    }
    return null;
  }
  const out = intentar(-1);
  if (out) out.inicio = Math.max(0, perfil.filaEncabezado || 0);
  return out;
}

function letraAColumna(l) {
  let n = 0;
  for (const ch of l) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Devuelve el primer CUIT/CUIL válido del texto (11 dígitos, con o sin guiones 20-12345678-9),
 * validando prefijo y dígito verificador. Ignora CBU (22 dígitos) y números de comprobante.
 */
function extraerCuit(textoLinea, cuitsIgnorar) {
  const ignorar = String(cuitsIgnorar || '').split(',').map(s => s.replace(/\D/g, '')).filter(Boolean);
  const tramos = String(textoLinea).match(/[0-9-]+/g) || [];
  for (const tramo of tramos) {
    const t = tramo.replace(/^-+|-+$/g, '');
    const candidatos = [];
    if (/^\d{11}$/.test(t) || /^\d{2}-\d{8}-\d$/.test(t)) candidatos.push(t.replace(/-/g, ''));
    t.split('-').forEach(p => { if (p.length === 11) candidatos.push(p); });
    for (const c of candidatos) {
      if (esCuitValido(c) && ignorar.indexOf(c) < 0) return c;
    }
  }
  return '';
}

function esCuitValido(c) {
  if (!/^\d{11}$/.test(c)) return false;
  if (['20', '23', '24', '25', '26', '27', '30', '33', '34'].indexOf(c.substr(0, 2)) < 0) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let s = 0;
  for (let i = 0; i < 10; i++) s += Number(c[i]) * pesos[i];
  let dv = 11 - (s % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) return false;
  return dv === Number(c[10]);
}

/**
 * Lector de fechas. Reconoce, entre otros:
 *   30/10/2026 · 30-10-26 · 30.10.2026 · 30 10 2026     (día/mes/año, lo habitual en Argentina)
 *   10/30/2026                                         (mes/día/año, si la columna lo indica: ver ordenDeFechas)
 *   2026-10-30 · 2026/10/30 · 2026-10-30T00:00:00      (año primero, ISO)
 *   20261030                                           (sin separadores)
 *   30-oct-2026 · 30 OCT 26 · 30 de octubre de 2026    (mes en letras, español o inglés)
 *   Oct 30, 2026 · October 30 2026                     (mes en letras primero)
 *   jueves 30/10/2026 · 30/10/2026 14:35               (día de la semana u hora: se ignoran)
 *   46325 (número o texto)                             (serial de fecha de Excel)
 * orden: 'dmy' (por defecto) o 'mdy' para las fechas numéricas ambiguas.
 * Devuelve {y,m,d} o null.
 */
const MESES = { ene: 1, jan: 1, feb: 2, mar: 3, abr: 4, apr: 4, may: 5, jun: 6, jul: 7, ago: 8, aug: 8,
  sep: 9, set: 9, oct: 10, nov: 11, dic: 12, dec: 12 };

function mesDeTexto_(t) {
  return MESES[String(t).toLowerCase().slice(0, 3)] || 0;
}

function fechaValida_(y, m, d) {
  if (y < 100) y += 2000;
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const f = new Date(Date.UTC(y, m - 1, d));
  if (f.getUTCMonth() !== m - 1) return null; // 31/02 y similares
  return { y, m, d };
}

function desdeSerial_(n) {
  if (n < 20000 || n > 80000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 864e5);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

/** Prepara el texto: minúsculas, sin acentos, sin día de la semana, sin hora ni "de". */
function textoFecha_(v) {
  let s = String(v).trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/^(lunes|martes|miercoles|jueves|viernes|sabado|domingo|lun|mar|mie|jue|vie|sab|dom|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\.?,?\s+/, '');
  s = s.replace(/t\d{1,2}:\d{2}.*$/, '');               // ISO: 2026-10-30T00:00:00
  s = s.replace(/\s+\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?\s*(hs?\.?)?$/, ''); // hora al final
  s = s.replace(/\bde(l)?\b/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
}

function convertirFecha(v, orden) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : fechaValida_(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number') {
    if (v >= 19900101 && v <= 21001231) return convertirFecha(String(Math.floor(v)), orden); // 20261030
    return desdeSerial_(v);
  }
  const s = textoFecha_(v);
  if (!s) return null;
  let m;
  // Año primero: 2026-10-30, 2026/10/30, 2026.10.30
  if ((m = s.match(/^(\d{4})[\/.\-\s](\d{1,2})[\/.\-\s](\d{1,2})$/))) return fechaValida_(+m[1], +m[2], +m[3]);
  // Numérica de tres partes: 30/10/2026, 10/30/2026, 30-10-26, 30 10 2026
  if ((m = s.match(/^(\d{1,2})[\/.\-\s](\d{1,2})[\/.\-\s](\d{2}|\d{4})$/))) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (a > 12) return fechaValida_(y, b, a);
    if (b > 12) return fechaValida_(y, a, b);
    return orden === 'mdy' ? fechaValida_(y, a, b) : fechaValida_(y, b, a);
  }
  // Día y mes en letras: 30-oct-2026, 30 octubre 2026, 30/oct/26, 30.oct.2026
  if ((m = s.match(/^(\d{1,2})[\/.\-\s]+([a-z]{3,})\.?[\/.\-\s,]+(\d{2}|\d{4})$/))) {
    const mes = mesDeTexto_(m[2]);
    return mes ? fechaValida_(+m[3], mes, +m[1]) : null;
  }
  // Mes en letras primero: oct 30, 2026 · october 30 2026 · oct-30-2026
  if ((m = s.match(/^([a-z]{3,})\.?[\/.\-\s]+(\d{1,2}),?[\/.\-\s]+(\d{2}|\d{4})$/))) {
    const mes = mesDeTexto_(m[1]);
    return mes ? fechaValida_(+m[3], mes, +m[2]) : null;
  }
  // Mes en letras y año, con el día al final: 2026-oct-30
  if ((m = s.match(/^(\d{4})[\/.\-\s]+([a-z]{3,})\.?[\/.\-\s]+(\d{1,2})$/))) {
    const mes = mesDeTexto_(m[2]);
    return mes ? fechaValida_(+m[1], mes, +m[3]) : null;
  }
  // Sin separadores: 20261030 (año primero) o 30102026 (día primero)
  if ((m = s.match(/^(\d{8})$/))) {
    const t = m[1];
    if (/^(19|20)\d{2}(0[1-9]|1[0-2])/.test(t)) return fechaValida_(+t.slice(0, 4), +t.slice(4, 6), +t.slice(6, 8));
    return fechaValida_(+t.slice(4, 8), +t.slice(2, 4), +t.slice(0, 2));
  }
  // Serial de Excel guardado como texto
  if (/^\d{5}(\.\d+)?$/.test(s)) return desdeSerial_(parseFloat(s));
  return null;
}

/**
 * Mira todas las fechas de una columna para decidir si las numéricas ambiguas (05/06/2026)
 * son día/mes ('dmy', lo habitual) o mes/día ('mdy', exportaciones en formato de EE. UU.).
 */
function ordenDeFechas(valores) {
  let dmy = 0, mdy = 0;
  for (const v of valores) {
    if (typeof v !== 'string') continue;
    const m = textoFecha_(v).match(/^(\d{1,2})[\/.\-\s](\d{1,2})[\/.\-\s](\d{2}|\d{4})$/);
    if (!m) continue;
    if (+m[1] > 12) dmy++;
    else if (+m[2] > 12) mdy++;
  }
  return mdy > 0 && dmy === 0 ? 'mdy' : 'dmy';
}

/** Números como 1234.5, "1.234,56", "-1.234,56", "(1.234,56)", "$ 1.234,56", "1234,56-". */
function numero(v) {
  if (typeof v === 'number') return v;
  let s = String(v === null || v === undefined ? '' : v).replace(/[$\s ]/g, '');
  if (!s) return 0;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/-$/.test(s)) { neg = true; s = s.slice(0, -1); }
  if (s.indexOf(',') >= 0) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = parseFloat(s);
  if (isNaN(n)) return 0;
  return neg ? -Math.abs(n) : n;
}

function texto(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v);
  return String(v).trim();
}

function limpiar(s) {
  return String(s).replace(/[\r\n\t ]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function normalizar(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\./g, '').trim();
}

function serialExcel(y, m, d) {
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5;
}

function dos(n) { return (n < 10 ? '0' : '') + n; }
function fechaTexto(f) { return dos(f.d) + '/' + dos(f.m) + '/' + f.y; }

/** Formato del template: 2026.08.11-26 (mismo mes) o 2026.08.28-09.03 (meses distintos). */
function estadoDeCuenta(desde, hasta) {
  const ini = desde.y + '.' + dos(desde.m) + '.' + dos(desde.d);
  if (desde.y === hasta.y && desde.m === hasta.m) return ini + '-' + dos(hasta.d);
  if (desde.y === hasta.y) return ini + '-' + dos(hasta.m) + '.' + dos(hasta.d);
  return ini + '-' + hasta.y + '.' + dos(hasta.m) + '.' + dos(hasta.d);
}

function redondear_(x) { return Math.round(x * 100) / 100; }

const API = {
  convertirExtracto, convertirPdf, armarResultado, resolverColumnas, extraerCuit, esCuitValido,
  convertirFecha, ordenDeFechas, numero, texto, limpiar, normalizar, serialExcel, fechaTexto, estadoDeCuenta,
  redondear: redondear_, PERFIL_AUTOMATICO
};
if (typeof module !== 'undefined' && module.exports) module.exports = API;
else if (typeof window !== 'undefined') window.Conversion = API;