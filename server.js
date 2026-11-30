'use strict';

const express = require('express');
const multer = require('multer');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');
const { Document, Packer, Paragraph, Table, TableRow, TableCell, WidthType, HeadingLevel, AlignmentType } = require('docx');

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const MAX_FILE_SIZE = 15 * 1024 * 1024;

app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
  fileFilter: (req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();
    if (name.endsWith('.pdf') || name.endsWith('.docx') || name.endsWith('.txt')) return cb(null, true);
    cb(new Error('Підтримуються лише PDF, DOCX та TXT. Для DOC (старий формат) скопіюйте текст у поле.'));
  }
});

function cleanText(value) {
  return String(value || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim();
}

async function extractText(file) {
  if (!file) return '';
  const name = (file.originalname || '').toLowerCase();
  if (name.endsWith('.pdf')) {
    const parsed = await pdfParse(file.buffer);
    return cleanText(parsed.text);
  }
  if (name.endsWith('.docx')) {
    const parsed = await mammoth.extractRawText({ buffer: file.buffer });
    return cleanText(parsed.value);
  }
  return cleanText(file.buffer.toString('utf8'));
}

async function callGemini(prompt) {
  if (!GEMINI_API_KEY) {
    const error = new Error('На сервері не задано GEMINI_API_KEY.');
    error.status = 500;
    throw error;
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
    }),
    signal: AbortSignal.timeout(120000)
  });

  const raw = await response.text();
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = { raw }; }

  if (!response.ok) {
    const message = payload?.error?.message || `Gemini HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }

  const text = payload?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  if (!text) throw new Error('Gemini повернув порожню відповідь.');
  return text;
}

function parseJson(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('Не вдалося прочитати структуровану відповідь Gemini. Спробуйте ще раз або скоротіть текст програми.');
}

app.post('/api/generate', upload.single('programFile'), async (req, res) => {
  try {
    const programText = cleanText(req.body.programText) || await extractText(req.file);
    if (!programText) return res.status(400).json({ error: 'Завантажте навчальну програму або вставте її текст.' });
    if (programText.length < 80) return res.status(400).json({ error: 'У програмі замало тексту. Перевірте файл або вставте повний текст.' });

    const subject = cleanText(req.body.subject);
    const grade = cleanText(req.body.grade);
    const year = cleanText(req.body.year);
    const period = cleanText(req.body.period);
    const hoursPerWeek = Number(req.body.hoursPerWeek);
    const startDate = cleanText(req.body.startDate);
    const endDate = cleanText(req.body.endDate);
    const lessonDays = cleanText(req.body.lessonDays);
    const holidays = cleanText(req.body.holidays);
    const semester1Plan = cleanText(req.body.semester1Plan);
    const lastCoveredTopic = cleanText(req.body.lastCoveredTopic);

    if (!subject || !grade || !year || !period || hoursPerWeek < 1 || !startDate || !endDate || !lessonDays) {
      return res.status(400).json({ error: 'Заповніть предмет, клас, навчальний рік, період, години, дати та дні проведення уроків.' });
    }

    const prompt = `
Ти — досвідчений педагог спеціальної школи України, який укладає календарно-тематичне планування для учнів з легкими інтелектуальними порушеннями.
Працюй лише з наданою навчальною програмою. Не вигадуй тем, не додавай змісту, якого немає в програмі. Зберігай послідовність тем і розділів.

ПОВНА НАВЧАЛЬНА ПРОГРАМА:
${programText}

ПАРАМЕТРИ:
Предмет: ${subject}
Клас: ${grade}
Навчальний рік: ${year}
Період: ${period}
Годин на тиждень: ${hoursPerWeek}
Початок періоду: ${startDate}
Кінець періоду: ${endDate}
Дні уроків: ${lessonDays}
Канікули/дати без уроків: ${holidays || 'Не вказано'}
Остання фактично пройдена тема: ${lastCoveredTopic || 'Не вказано'}
Планування І семестру для продовження: ${semester1Plan || 'Не надано'}

ЗАВДАННЯ:
1) Підготуй тільки календарне планування для вказаного періоду.
2) Якщо період — «І семестр», розподіли на нього лише відповідну початкову частину повної програми. Обов'язково залиш достатньо наступного матеріалу для ІІ семестру. Не намагайся втиснути всю програму в І семестр.
3) Якщо період — «ІІ семестр» і передано планування І семестру, продовжуй з наступного матеріалу після останньої теми І семестру, не повторюй уже заплановані теми. Якщо вказано фактично пройдену тему, продовжуй після неї.
4) Якщо період — «Весь навчальний рік», розподіли всю програму послідовно на весь рік.
5) Урахуй навчальний календар, канікули та дні проведення уроків. Не призначай дати в канікули або поза межами періоду.
6) Кількість годин кожного рядка — ціле число, зазвичай 1. Не перевищуй доступну кількість навчальних годин. Якщо навчальна програма задає години для тем, дотримуйся їх; якщо ні — розподіли обґрунтовано.
7) Для кожного уроку дай дату у форматі YYYY-MM-DD. Якщо дати неможливо визначити з параметрів, поверни порожню дату та поясни це у warnings.
8) Вихідна таблиця має рівно 4 колонки: «№ з/п», «Тема», «Кількість годин», «Дата».
9) Відповідь — лише коректний JSON, без markdown, за схемою:
{
 "title":"Календарно-тематичне планування",
 "subject":"...",
 "grade":"...",
 "year":"...",
 "period":"...",
 "hoursPerWeek":number,
 "totalHours":number,
 "warnings":["..."],
 "lessons":[{"number":1,"topic":"...","hours":1,"date":"YYYY-MM-DD"}]
}
10) Поверни лише рядки для вибраного періоду. Не додавай передмови чи пояснень поза JSON.
`;

    const answer = await callGemini(prompt);
    const result = parseJson(answer);
    if (!Array.isArray(result.lessons) || result.lessons.length === 0) {
      return res.status(502).json({ error: 'Gemini не сформував рядки планування. Перевірте текст програми та повторіть спробу.' });
    }

    result.lessons = result.lessons.map((row, index) => ({
      number: index + 1,
      topic: String(row.topic || '').trim(),
      hours: Math.max(1, Number(row.hours) || 1),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(row.date || '')) ? String(row.date) : ''
    })).filter(row => row.topic);

    result.subject = subject;
    result.grade = grade;
    result.year = year;
    result.period = period;
    result.hoursPerWeek = hoursPerWeek;
    result.totalHours = result.lessons.reduce((sum, row) => sum + row.hours, 0);
    res.json(result);
  } catch (error) {
    console.error('[GENERATE ERROR]', error);
    res.status(error.status || 500).json({ error: 'Не вдалося створити календарне планування.', details: error.message || 'Невідома помилка.' });
  }
});

app.post('/api/export-docx', async (req, res) => {
  try {
    const data = req.body || {};
    if (!Array.isArray(data.lessons) || !data.lessons.length) return res.status(400).json({ error: 'Немає рядків для експорту.' });

    const header = new TableRow({
      children: ['№ з/п', 'Тема', 'Кількість годин', 'Дата'].map(text =>
        new TableCell({ children: [new Paragraph({ text, bold: true })], width: { size: 25, type: WidthType.PERCENTAGE } })
      )
    });

    const rows = data.lessons.map((lesson, i) => new TableRow({
      children: [
        String(i + 1),
        String(lesson.topic || ''),
        String(lesson.hours || 1),
        String(lesson.date || '')
      ].map(text => new TableCell({
        children: [new Paragraph(text)],
        width: { size: 25, type: WidthType.PERCENTAGE }
      }))
    }));

    const doc = new Document({
      sections: [{
        children: [
          new Paragraph({ text: String(data.title || 'Календарно-тематичне планування'), heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER }),
          new Paragraph(`Предмет: ${data.subject || ''}    Клас: ${data.grade || ''}`),
          new Paragraph(`Навчальний рік: ${data.year || ''}    Період: ${data.period || ''}`),
          new Paragraph(`Кількість годин на тиждень: ${data.hoursPerWeek || ''}    Усього годин: ${data.totalHours || ''}`),
          new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [header, ...rows] })
        ]
      }]
    });

    const buffer = await Packer.toBuffer(doc);
    const safeName = `kalendarne-planuvannia-${String(data.period || 'plan').replace(/[^\p{L}\p{N}-]+/gu, '-')}.docx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    res.send(buffer);
  } catch (error) {
    console.error('[EXPORT ERROR]', error);
    res.status(500).json({ error: 'Не вдалося створити Word-файл.', details: error.message });
  }
});

app.get('/api/health', (req, res) => res.json({ ok: true, model: GEMINI_MODEL }));

app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err);
  res.status(err.status || 400).json({ error: err.message || 'Помилка сервера.' });
});

app.listen(PORT, () => console.log(`Calendar planner running on port ${PORT}`));
