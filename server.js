
'use strict';

const express = require('express');
const multer = require('multer');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');

const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  HeadingLevel,
  AlignmentType
} = require('docx');

const app = express();

const PORT = Number(process.env.PORT) || 10000;

const GEMINI_API_KEY = String(
  process.env.GEMINI_API_KEY || ''
).trim();

const PRIMARY_MODEL = String(
  process.env.GEMINI_MODEL || 'gemini-3.8-flash'
).trim();

const FALLBACK_MODEL = String(
  process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite'
).trim();

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/interactions';

const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_RETRIES = 3;

app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const name = (file.originalname || '').toLowerCase();

    if (
      name.endsWith('.pdf') ||
      name.endsWith('.docx') ||
      name.endsWith('.txt')
    ) {
      return cb(null, true);
    }

    cb(new Error(
      'Підтримуються лише PDF, DOCX та TXT. Для DOC скопіюйте текст у поле.'
    ));
  }
});

// ==================================================
// ДОПОМІЖНІ ФУНКЦІЇ
// ==================================================

function cleanText(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function extractText(file) {
  if (!file) return '';

  const name = (file.originalname || '').toLowerCase();

  if (name.endsWith('.pdf')) {
    const parsed = await pdfParse(file.buffer);
    return cleanText(parsed.text);
  }

  if (name.endsWith('.docx')) {
    const parsed = await mammoth.extractRawText({
      buffer: file.buffer
    });

    return cleanText(parsed.value);
  }

  return cleanText(file.buffer.toString('utf8'));
}

// ==================================================
// СХЕМА JSON
// ==================================================

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    title: {
      type: 'string'
    },
    subject: {
      type: 'string'
    },
    grade: {
      type: 'string'
    },
    year: {
      type: 'string'
    },
    period: {
      type: 'string'
    },
    hoursPerWeek: {
      type: 'integer'
    },
    totalHours: {
      type: 'integer'
    },
    warnings: {
      type: 'array',
      items: {
        type: 'string'
      }
    },
    lessons: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          number: {
            type: 'integer'
          },
          topic: {
            type: 'string'
          },
          hours: {
            type: 'integer'
          },
          date: {
            type: 'string'
          }
        },
        required: [
          'number',
          'topic',
          'hours',
          'date'
        ]
      }
    }
  },
  required: [
    'title',
    'subject',
    'grade',
    'year',
    'period',
    'hoursPerWeek',
    'totalHours',
    'warnings',
    'lessons'
  ]
};

// ==================================================
// ВИТЯГУВАННЯ ТЕКСТУ З ВІДПОВІДІ GEMINI
// ==================================================

function getOutputText(payload) {
  if (
    typeof payload.output_text === 'string' &&
    payload.output_text.trim()
  ) {
    return payload.output_text.trim();
  }

  let output = '';

  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (
        step.type === 'model_output' &&
        Array.isArray(step.content)
      ) {
        for (const item of step.content) {
          if (
            item.type === 'text' &&
            typeof item.text === 'string'
          ) {
            output += item.text;
          }
        }
      }
    }
  }

  return output.trim();
}

// ==================================================
// ЗАПИТ ДО ОДНІЄЇ МОДЕЛІ
// ==================================================

async function callOneModel(model, prompt) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      console.log(
        `[GEMINI] ${model}: спроба ${attempt}/${MAX_RETRIES}`
      );

      const response = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
        },

        body: JSON.stringify({
          model: model,
          input: prompt,
          store: false,

          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: RESPONSE_SCHEMA
          }
        }),

        signal: AbortSignal.timeout(120000)
      });

      const raw = await response.text();

      let payload;

      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {
          raw: raw
        };
      }

      if (!response.ok) {
        const message =
          payload?.error?.message ||
          payload?.message ||
          `Gemini HTTP ${response.status}`;

        const error = new Error(message);
        error.status = response.status;

        const temporaryStatuses = [
          408, 429, 500, 502, 503, 504
        ];

        error.temporary =
          temporaryStatuses.includes(response.status);

        error.modelUnavailable =
          response.status === 404;

        throw error;
      }

      const output = getOutputText(payload);

      if (!output) {
        throw new Error(
          'Gemini повернув порожню відповідь.'
        );
      }

      console.log(`[GEMINI] Успішна відповідь від ${model}`);

      return output;

    } catch (error) {
      lastError = error;

      const temporary =
        error.temporary ||
        error.name === 'TimeoutError' ||
        error.name === 'AbortError';

      if (error.modelUnavailable) {
        throw error;
      }

      if (!temporary) {
        throw error;
      }

      if (attempt < MAX_RETRIES) {
        const delay = attempt * 5000;

        console.log(
          `[GEMINI] Тимчасова помилка. Повтор через ${delay / 1000} сек.`
        );

        await sleep(delay);
      }
    }
  }

  throw lastError || new Error(
    `Модель ${model} не відповідає.`
  );
}

// ==================================================
// ОСНОВНИЙ ЗАПИТ З РЕЗЕРВНОЮ МОДЕЛЛЮ
// ==================================================

async function callGemini(prompt) {
  if (!GEMINI_API_KEY) {
    const error = new Error(
      'Не задано GEMINI_API_KEY у налаштуваннях Render.'
    );

    error.status = 500;
    throw error;
  }

  const models = [
    PRIMARY_MODEL,
    FALLBACK_MODEL
  ].filter((model, index, arr) => {
    return model && arr.indexOf(model) === index;
  });

  let lastError;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];

    try {
      console.log(
        `[GEMINI] Запускаємо модель: ${model}`
      );

      const answer = await callOneModel(
        model,
        prompt
      );

      return answer;

    } catch (error) {
      lastError = error;

      console.error(
        `[GEMINI] Модель ${model} не спрацювала:`,
        error.message
      );

      const hasFallback = i < models.length - 1;

      const canSwitch =
        error.temporary ||
        error.modelUnavailable ||
        error.name === 'TimeoutError' ||
        error.name === 'AbortError';

      if (!hasFallback || !canSwitch) {
        throw error;
      }

      console.log(
        `[GEMINI] Перемикаємося на резервну модель: ${models[i + 1]}`
      );
    }
  }

  throw lastError || new Error(
    'Усі моделі Gemini недоступні.'
  );
}

// ==================================================
// ПАРСИНГ JSON
// ==================================================

function parseJson(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {}

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');

  if (start >= 0 && end > start) {
    return JSON.parse(
      cleaned.slice(start, end + 1)
    );
  }

  throw new Error(
    'Не вдалося прочитати JSON-відповідь Gemini. Спробуйте скоротити текст навчальної програми.'
  );
}

// ==================================================
// СТВОРЕННЯ КАЛЕНДАРНОГО ПЛАНУВАННЯ
// ==================================================

app.post(
  '/api/generate',
  upload.single('programFile'),
  async (req, res) => {
    try {
      const programText =
        cleanText(req.body.programText) ||
        await extractText(req.file);

      if (!programText) {
        return res.status(400).json({
          error: 'Завантажте навчальну програму або вставте її текст.'
        });
      }

      if (programText.length < 80) {
        return res.status(400).json({
          error: 'У програмі замало тексту. Перевірте файл або вставте повний текст.'
        });
      }

      const subject = cleanText(req.body.subject);
      const grade = cleanText(req.body.grade);
      const year = cleanText(req.body.year);
      const period = cleanText(req.body.period);

      const hoursPerWeek = Number(
        req.body.hoursPerWeek
      );

      const startDate = cleanText(req.body.startDate);
      const endDate = cleanText(req.body.endDate);
      const lessonDays = cleanText(req.body.lessonDays);
      const holidays = cleanText(req.body.holidays);

      const semester1Plan = cleanText(
        req.body.semester1Plan
      );

      const lastCoveredTopic = cleanText(
        req.body.lastCoveredTopic
      );

      // Нові поля: модулі І та ІІ семестрів.
      const semester1Modules = cleanText(
        req.body.semester1Modules
      );

      const semester2Modules = cleanText(
        req.body.semester2Modules
      );

      if (
        !subject ||
        !grade ||
        !year ||
        !period ||
        !Number.isFinite(hoursPerWeek) ||
        hoursPerWeek < 1 ||
        !startDate ||
        !endDate ||
        !lessonDays
      ) {
        return res.status(400).json({
          error: 'Заповніть предмет, клас, навчальний рік, період, години, дати та дні проведення уроків.'
        });
      }

      const prompt = `
Ти — досвідчений педагог спеціальної школи України, який укладає календарно-тематичне планування для учнів з легкими інтелектуальними порушеннями.

Працюй лише з наданою навчальною програмою.
Не вигадуй тем і не додавай змісту, якого немає в програмі.
Зберігай послідовність тем і розділів.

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
Канікули та дати без уроків: ${holidays || 'Не вказано'}
Остання фактично пройдена тема: ${lastCoveredTopic || 'Не вказано'}
Планування І семестру для продовження: ${semester1Plan || 'Не надано'}

ПОБАЖАННЯ ЩОДО МОДУЛІВ:
Модулі І семестру: ${semester1Modules || 'Не задано. Визнач самостійно за навчальною програмою.'}
Модулі ІІ семестру: ${semester2Modules || 'Не задано. Визнач самостійно за навчальною програмою.'}

ЗАВДАННЯ:

1. Підготуй календарно-тематичне планування тільки для вибраного періоду.

2. Якщо період — І семестр, розподіли на нього лише відповідну початкову частину повної програми. Залиш достатньо наступного матеріалу для ІІ семестру. Не вміщуй усю програму в І семестр.

3. Якщо період — ІІ семестр і передано планування І семестру, продовжуй із наступного матеріалу. Не повторюй уже заплановані теми. Якщо вказано останню фактично пройдену тему, продовжуй після неї.

4. Якщо період — Весь навчальний рік, розподіли всю програму послідовно на весь рік.

5. Урахуй навчальний календар, канікули та дні проведення уроків. Не призначай уроки на канікули або поза межами періоду.

6. Кількість годин кожного рядка — ціле число, зазвичай 1. Не перевищуй доступну кількість навчальних годин. Якщо програма задає години для тем, дотримуйся їх.

7. Для кожного уроку вкажи дату у форматі YYYY-MM-DD. Дати мають відповідати зазначеним дням тижня.

8. Вихідна таблиця повинна мати рівно 4 колонки:
«№ з/п», «Тема», «Кількість годин», «Дата».

9. Поверни тільки коректний JSON відповідно до заданої структури.

10. Не додавай пояснень поза JSON.

11. Якщо інформації недостатньо для точного визначення дат або годин, зазнач це у warnings.

12. Не створюй порожніх тем і не повторюй однакові теми без потреби.

13. ОБОВ'ЯЗКОВО враховуй побажання щодо модулів:
- Якщо для відповідного семестру вказано назви модулів, включай у планування саме ці модулі та розподіляй теми навчальної програми відповідно до них.
- Якщо біля назви модуля вказано кількість годин, дотримуйся цієї кількості годин настільки, наскільки це узгоджується із загальною кількістю доступних годин і навчальною програмою.
- Якщо назву модуля вказано без годин, самостійно визнач доцільну кількість годин для цього модуля на основі обсягу матеріалу в навчальній програмі та доступного часу.
- Якщо поле модулів певного семестру порожнє, самостійно визнач модулі та їхню послідовність за навчальною програмою.
- Не вигадуй нових модулів, якщо в програмі є відповідні назви або змістові розділи. Якщо назви користувача відрізняються від формулювань програми, збережи назви користувача, але наповнюй їх темами з програми.

14. Якщо період — І семестр:
- Використовуй побажання з поля «Модулі І семестру».
- Не включай до І семестру модулі, які користувач прямо відніс до ІІ семестру.
- Залиш матеріал для ІІ семестру. Не намагайся охопити всю навчальну програму.

15. Якщо період — ІІ семестр:
- Використовуй побажання з поля «Модулі ІІ семестру».
- Враховуй модулі І семестру, якщо вони вказані, а також надане планування І семестру та останню фактично пройдену тему.
- Не повторюй теми й модулі, які вже опрацьовані або заплановані в І семестрі.
- Якщо модулі ІІ семестру не вказані, визнач продовження самостійно за послідовністю повної програми.

16. Якщо період — Весь навчальний рік:
- Розподіли програму на весь навчальний рік.
- Якщо задані модулі обох семестрів, дотримуйся розподілу: спочатку модулі І семестру, потім модулі ІІ семестру.
- Не дублюй теми між семестрами.
- Якщо години модулів не вказані, самостійно розподіли загальну кількість годин між модулями обох семестрів.

17. Години, зазначені для модулів, є побажанням щодо розподілу часу. Загальна кількість годин у результаті має відповідати доступному навчальному часу в межах вибраного періоду. Якщо задані години модулів у сумі не узгоджуються з доступним часом, не приховуй цю невідповідність: зроби найкращий можливий розподіл і додай пояснення до масиву warnings.
`;

      console.log(
        '[GENERATE] Початок створення планування'
      );

      const answer = await callGemini(prompt);

      const result = parseJson(answer);

      if (
        !result ||
        !Array.isArray(result.lessons) ||
        result.lessons.length === 0
      ) {
        return res.status(502).json({
          error: 'Gemini не сформував рядки планування. Перевірте текст програми та повторіть спробу.'
        });
      }

      result.lessons = result.lessons
        .map((row, index) => ({
          number: index + 1,

          topic: String(
            row.topic || ''
          ).trim(),

          hours: Math.max(
            1,
            Math.round(Number(row.hours) || 1)
          ),

          date: /^\d{4}-\d{2}-\d{2}$/.test(
            String(row.date || '')
          )
            ? String(row.date)
            : ''
        }))
        .filter(row => row.topic);

      if (!result.lessons.length) {
        return res.status(502).json({
          error: 'Gemini повернув порожній список тем.'
        });
      }

      result.title =
        result.title ||
        'Календарно-тематичне планування';

      result.subject = subject;
      result.grade = grade;
      result.year = year;
      result.period = period;
      result.hoursPerWeek = hoursPerWeek;

      result.totalHours = result.lessons.reduce(
        (sum, row) => sum + row.hours,
        0
      );

      result.warnings = Array.isArray(result.warnings)
        ? result.warnings
        : [];

      console.log(
        `[GENERATE] Успішно. Рядків: ${result.lessons.length}, годин: ${result.totalHours}`
      );

      res.json(result);

    } catch (error) {
      console.error(
        '[GENERATE ERROR]',
        error
      );

      let message = error.message ||
        'Невідома помилка.';

      if (
        error.temporary ||
        error.status === 429 ||
        error.status === 503 ||
        error.status === 504
      ) {
        message =
          'Основна та резервна моделі Gemini тимчасово перевантажені. Спробуйте ще раз пізніше. Деталі: ' +
          message;
      }

      res.status(error.status || 500).json({
        error: 'Не вдалося створити календарне планування.',
        details: message
      });
    }
  }
);

// ==================================================
// ЕКСПОРТ У WORD
// ==================================================

app.post('/api/export-docx', async (req, res) => {
  try {
    const data = req.body || {};

    if (
      !Array.isArray(data.lessons) ||
      !data.lessons.length
    ) {
      return res.status(400).json({
        error: 'Немає рядків для експорту.'
      });
    }

    const header = new TableRow({
      children: [
        '№ з/п',
        'Тема',
        'Кількість годин',
        'Дата'
      ].map(text =>
        new TableCell({
          children: [
            new Paragraph({
              children: [
                new TextRun({
                  text: text,
                  bold: true
                })
              ]
            })
          ],
          width: {
            size: 25,
            type: WidthType.PERCENTAGE
          }
        })
      )
    });

    const rows = data.lessons.map(
      (lesson, index) => {
        const values = [
          String(index + 1),
          String(lesson.topic || ''),
          String(lesson.hours || 1),
          String(lesson.date || '')
        ];

        return new TableRow({
          children: values.map(text =>
            new TableCell({
              children: [
                new Paragraph(text)
              ],
              width: {
                size: 25,
                type: WidthType.PERCENTAGE
              }
            })
          )
        });
      }
    );

    const doc = new Document({
      sections: [
        {
          children: [
            new Paragraph({
              text: String(
                data.title ||
                'Календарно-тематичне планування'
              ),
              heading: HeadingLevel.HEADING_1,
              alignment: AlignmentType.CENTER
            }),

            new Paragraph(
              `Предмет: ${data.subject || ''}    Клас: ${data.grade || ''}`
            ),

            new Paragraph(
              `Навчальний рік: ${data.year || ''}    Період: ${data.period || ''}`
            ),

            new Paragraph(
              `Кількість годин на тиждень: ${data.hoursPerWeek || ''}    Усього годин: ${data.totalHours || ''}`
            ),

            new Table({
              width: {
                size: 100,
                type: WidthType.PERCENTAGE
              },
              rows: [
                header,
                ...rows
              ]
            })
          ]
        }
      ]
    });

    const buffer = await Packer.toBuffer(doc);

    const safeName =
      `kalendarne-planuvannia-${String(
        data.period || 'plan'
      ).replace(/[^\p{L}\p{N}-]+/gu, '-')}.docx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`
    );

    res.send(buffer);

  } catch (error) {
    console.error(
      '[EXPORT ERROR]',
      error
    );

    res.status(500).json({
      error: 'Не вдалося створити Word-файл.',
      details: error.message
    });
  }
});

// ==================================================
// ПЕРЕВІРКА СЕРВЕРА
// ==================================================

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    primaryModel: PRIMARY_MODEL,
    fallbackModel: FALLBACK_MODEL,
    api: 'Gemini Interactions API'
  });
});

// ==================================================
// ОБРОБКА ПОМИЛОК
// ==================================================

app.use((err, req, res, next) => {
  console.error(
    '[SERVER ERROR]',
    err
  );

  res.status(err.status || 400).json({
    error: err.message || 'Помилка сервера.'
  });
});

// ==================================================
// ЗАПУСК СЕРВЕРА
// ==================================================

app.listen(PORT, () => {
  console.log(
    `Calendar planner running on port ${PORT}`
  );

  console.log(
    `Основна модель: ${PRIMARY_MODEL}`
  );

  console.log(
    `Резервна модель: ${FALLBACK_MODEL}`
  );

  console.log(
    'API: Gemini Interactions API'
  );
});
