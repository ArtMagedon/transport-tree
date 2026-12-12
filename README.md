<!-- Transport Tree documentation -->
<div align="center">
  <h1>Transport Tree</h1>
  <p><strong>Исследование транспортной доступности Москвы и построение дерева маршрутов на карте</strong></p>
  <p>Интерактивная карта · Поиск остановок · Пересадки · Экспорт проектов</p>
  <p>
    <a href="https://github.com/ArtMagedon/transport-tree/actions/workflows/ci.yml"><img src="https://github.com/ArtMagedon/transport-tree/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" alt="React 19">
    <img src="https://img.shields.io/badge/MapLibre_GL-5-396CB2?logo=maplibre&logoColor=white" alt="MapLibre GL">
    <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL 16">
    <img src="https://img.shields.io/badge/PostGIS-3.4-336791?logo=postgresql&logoColor=white" alt="PostGIS 3.4">
  </p>
  <p><a href="#запуск-сервиса">Запуск</a> · <a href="#возможности">Возможности</a> · <a href="#архитектура">Архитектура</a> · <a href="#тестирование">Тестирование</a> · <a href="DEVELOPMENT_LOG.md">Журнал разработки</a></p>
</div>

---

## О проекте

**Transport Tree** — веб-приложение для исследования транспортной доступности Москвы. Пользователь выбирает точку на карте, находит рядом остановки и маршруты, а затем вручную строит дерево возможных пересадок. Выбранные маршруты и связи отображаются на карте и в боковой панели.

Это технический MVP: интерфейс, API, Graph Engine и пространственная схема БД реализованы, но актуальная транспортная сеть не входит в поставку. Для отображения реальных маршрутов необходимо импортировать набор с проверенными источником, датой актуальности и условиями использования.

## Возможности

| Возможность | Описание |
| --- | --- |
| Карта | MapLibre GL, выбор начальной точки, круг поиска и визуализация загруженных транспортных линий. |
| Поиск рядом | Поиск остановок и маршрутов в радиусе; диаметр области настраивается от 0 до 1000 м. |
| Виды транспорта | Фильтры автобус/электробус, трамвай, троллейбус, маршрутное такси, метро, МЦК и МЦД. Наличие зависит от импортированного набора. |
| Дерево маршрутов | Последовательный выбор стыкующихся маршрутов, несколько родительских связей и удаление недостижимых дочерних ветвей. |
| Настройки | Прозрачность доступных маршрутов, ширина панелей и фильтры транспорта. |
| Файлы .ttr | Локальный импорт и экспорт выбранных маршрутов, связей, стартовой точки и настроек проекта. |
| Импорт данных | Защищённый административный API для нормализованных транспортных данных в PostgreSQL/PostGIS. |

## Запуск сервиса

### Требования

Git, Docker Engine, Docker Compose V2 (команда docker compose) и доступ к интернету для загрузки контейнеров и картографических тайлов. Node.js на хосте не нужен: API и frontend собираются внутри контейнеров.

### 1. Склонируйте репозиторий и восстановите исходники

Исходный монорепозиторий хранится в архиве, разбитом на части. Скрипт restore-source.sh собирает архив, проверяет целостность и распаковывает его в каталог transport-tree-build/.

~~~bash
git clone https://github.com/ArtMagedon/transport-tree.git
cd transport-tree
./restore-source.sh
cd transport-tree-build
~~~

### 2. Настройте переменные окружения

~~~bash
cp .env.example .env
openssl rand -hex 32
~~~

Откройте .env и задайте собственные секреты:

~~~dotenv
POSTGRES_PASSWORD=<случайный-пароль-базы-данных>
ADMIN_TOKEN=<длинный-случайный-токен-для-административного-api>
GEOCODER_CONTACT=<контакт-для-nominatim>
~~~

Используйте разные случайные значения для пароля БД и ADMIN_TOKEN. Не публикуйте .env и не добавляйте его в Git. GEOCODER_CONTACT нужен для адресного поиска через Nominatim; без него поиск адресов будет отключён.

### 3. Соберите и запустите

Из каталога transport-tree-build/ выполните:

~~~bash
docker compose up --build -d
~~~

Compose запустит PostgreSQL/PostGIS, API и frontend. Состояние контейнеров и журналы:

~~~bash
docker compose ps
docker compose logs -f api web
~~~

### 4. Откройте сервис

| Компонент | Адрес |
| --- | --- |
| Веб-интерфейс | [http://localhost:8080](http://localhost:8080) |
| API health check | [http://localhost:3001/api/health](http://localhost:3001/api/health) |
| Справочник видов транспорта | [http://localhost:3001/api/transport-modes](http://localhost:3001/api/transport-modes) |
| PostgreSQL/PostGIS | localhost:5432, база transport_tree, пользователь transport |

Порты по умолчанию привязаны к localhost и недоступны извне машины.

### 5. Остановите сервис

Остановить контейнеры, сохранив данные БД:

~~~bash
docker compose down
~~~

Удалить контейнеры и том базы данных:

~~~bash
docker compose down -v
~~~

**Внимание:** docker compose down -v удаляет данные PostgreSQL в томе Compose.

### Обновление

~~~bash
cd transport-tree
git pull
./restore-source.sh
cd transport-tree-build
docker compose up --build -d
~~~

Файл .env и том базы данных не входят в архив исходников и должны сохраниться при обновлении.

## Локальная разработка

Требуется Node.js 22+. В каталоге transport-tree-build/ подготовьте конфигурацию, установите зависимости и запустите только БД:

~~~bash
cp .env.example .env
npm install
docker compose up -d db
~~~

В .env установите WEB_ORIGIN=http://localhost:5173. DATABASE_URL должен подключаться к localhost:5432 и использовать тот же пароль, что и POSTGRES_PASSWORD.

В первом терминале запустите API:

~~~bash
node --env-file=.env --watch apps/api/src/server.js
~~~

Во втором терминале запустите frontend:

~~~bash
VITE_API_BASE_URL=http://localhost:3001 npm run dev:web
~~~

Откройте [http://localhost:5173](http://localhost:5173). API доступно на http://localhost:3001. Для остановки процессов используйте Ctrl+C, затем docker compose stop db.

## Архитектура

| Компонент | Технологии | Назначение |
| --- | --- | --- |
| Frontend | React 19, Vite, MapLibre GL JS | Карта, интерфейс, локальные файлы .ttr. |
| Backend | Node.js 22, HTTP API | Поиск, геокодирование и импорт данных. |
| База данных | PostgreSQL 16, PostGIS 3.4 | Маршруты, варианты движения, остановки, пересадки и геометрии. |
| Graph Engine | JavaScript ES modules | Независимая от интерфейса логика графа. |
| Инфраструктура | Docker Compose, GitHub Actions | Контейнерный запуск и автоматические проверки. |

## Подключение транспортных данных

Реестр проверенных источников, даты актуальности и формальные условия допуска к импорту собраны в [документе по источникам данных](docs/data-sources.md). В CI проверяется, что источник не может стать импортируемым без подтверждённого официального происхождения, лицензии и полного обязательного покрытия.

Демонстрационная транспортная сеть не включена. Для отображения реальных маршрутов необходимо импортировать официальный набор. API принимает нормализованный JSON через POST /api/admin/import. Формат и обязательные поля описаны в transport-tree-build/docs/dataset-format.md, шаблон находится в transport-tree-build/examples/official-dataset.template.json.

Пример импорта подготовленного dataset.json:

~~~bash
cd transport-tree-build
set -a
. ./.env
set +a
curl --fail-with-body --request POST http://localhost:3001/api/admin/import \
  --header "Authorization: Bearer $ADMIN_TOKEN" \
  --header "Content-Type: application/json" \
  --data-binary @dataset.json
~~~

Импорт требует указать источник, ссылку, лицензию и дату актуальности. В обычном режиме принимаются наборы, помеченные как официальные. Тестовые наборы разрешаются только при ALLOW_TEST_DATASETS=true и metadata.testFixture=true; не включайте этот режим в публичном развёртывании. Поле official: true не заменяет проверку источника и лицензии.

## Источники и ограничения данных

На 12 декабря 2026 года ни один найденный источник пока не проходит все условия производственного импорта. Проверка и аргументация статусов ведутся в [каталоге источников](docs/data-sources.md).

- [Единый транспортный портал Москвы](https://transport.mos.ru/transport/schedule) публикует расписания и схемы движения, но наличие веб-страницы не доказывает доступность открытого машиночитаемого GTFS/API.
- [Официальный реестр маршрутов регулярных перевозок](https://www.mos.ru/upload/documents/files/3694/d_3322587275.pdf) содержит официальные сведения о маршрутах, пунктах, направлениях, перевозчиках и сроках действия, но не заменяет полные геопривязанные последовательности остановок и расписания.
- Открытые выгрузки data.mos.ru необходимо проверять по дате и полноте. Исторические наборы нельзя выдавать за актуальную сеть.

Маршрутные такси не включаются без подтверждения официального источника и условий использования. Цвета МЦК/МЦД должны браться из проверенных официальных атрибутов.

## Тестирование

Для проверки происхождения и пригодности источников из корня репозитория запустите:

~~~bash
node tools/data-sources/validate-catalog.mjs
node --test tools/data-sources/validate-catalog.test.mjs
~~~

~~~bash
npm run check
npm test
npm run build
~~~

Тесты Graph Engine и API используют встроенный node:test. GitHub Actions восстанавливает исходники, устанавливает зависимости, запускает проверки и собирает frontend. Workflow также поднимает Docker Compose с PostgreSQL/PostGIS и выполняет интеграционный smoke test API и web-контейнера. Результаты доступны во вкладке [Actions](https://github.com/ArtMagedon/transport-tree/actions).

## Текущие ограничения

- Актуальные официальные геоданные и полные расписания Москвы пока не подключены. Без импорта карта не покажет транспортные линии.
- Импортёр принимает нормализованный JSON; конвертеры конкретных форматов GTFS, PDF/XLSX и иных источников требуют отдельной реализации.
- Пересадки определяются по общим остановкам и таблице пеших переходов. Для точных временных стыковок нужны проверенные расписания; текущая фильтрация календарей и окон работы предварительная.
- Дерево пока отображается структурированным списком; интерактивный редактор графа с автоматической раскладкой ещё не реализован.
- Файлы .ttr хранятся локально в браузере; серверной синхронизации между устройствами нет.
- Для публичного развёртывания необходимы HTTPS, rate limiting, резервное копирование, аудит импорта и проверка условий использования тайлов и геокодера.

## Структура репозитория

~~~text
transport-tree/
├── README.md                 # Документация и инструкции запуска
├── DEVELOPMENT_LOG.md        # Журнал этапов, дефектов и проверок
├── restore-source.sh         # Сборка архива и восстановление исходников
├── data-sources/catalog.json # Реестр происхождения и пригодности источников
├── docs/data-sources.md      # Проверка официальных транспортных источников
├── tools/data-sources/       # Валидатор каталога и регрессионные тесты
└── source-bundle/            # Части архива исходного монорепозитория

transport-tree-build/         # Создаётся restore-source.sh
├── apps/api/                 # API, импортёр, миграции и тесты
├── apps/web/                 # React-интерфейс и карта
├── packages/graph-engine/   # Ядро графа и unit-тесты
├── docs/                     # Формат транспортного набора
├── examples/                 # Шаблон набора данных
├── docker-compose.yml        # PostgreSQL/PostGIS, API и web
└── package.json              # npm workspaces и команды проекта
~~~

## Журнал разработки

Хронология этапов, дефектов, исправлений и результатов проверок ведётся в [DEVELOPMENT_LOG.md](DEVELOPMENT_LOG.md).

## Лицензия

Файл LICENSE для исходного кода пока не добавлен. Перед внешним распространением проекта необходимо определить лицензию. Лицензии транспортных данных, картографических тайлов и геокодера проверяются отдельно.
