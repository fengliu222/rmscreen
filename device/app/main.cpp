// rmscreen-screen: shows HTML pages from the Server on the reMarkable 2 and sends taps back.
//   link.h      the WebSocket to the Server
//   pageview.h  Blitz pages on screen, touch, events
//   history.h   the last 10 pages, on disk
//   power.h     the power button, system sleep
//   here        start-up (config, fonts), wiring, the standby page, the debug input
// Files in /home/root/rmscreen/: config.json ({"server": "http(s)://...", "screen": "..."}),
// every .ttf / .otf / .ttc in fonts/, and standby.html, read once at start; history/.
//
// Debug input (only when RMSCREEN_DEBUG_PORT is set; listens on 127.0.0.1 only): one JSON object
// per line, answered with "ok" and the connection closed:
//   {"type":"tap","x":..,"y":..[,"hold":ms]}   press and release at window x,y
//   {"type":"swipe","dx":..,"dy":..}            press at the middle of the page, release dx,dy away
//   {"type":"power"}                            the power button
// They enter the window as mouse events, the same way Qt Quick delivers a real touch to the
// MouseAreas.
#include "history.h"
#include "link.h"
#include "pageview.h"
#include "power.h"
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFontDatabase>
#include <QGuiApplication>
#include <QMouseEvent>
#include <QQmlApplicationEngine>
#include <QTcpServer>
#include <QTcpSocket>

static const char *DIR = "/home/root/rmscreen/";

int main(int argc, char *argv[])
{
    // fontdb (text inside SVG) finds fonts through this file; it must be set before anything reads it.
    if (!qEnvironmentVariableIsSet("FONTCONFIG_FILE"))
        qputenv("FONTCONFIG_FILE", QByteArray(DIR) + "fonts.conf");
    QGuiApplication app(argc, argv);

    QFile configFile(QString(DIR) + "config.json");
    const QJsonObject config = configFile.open(QIODevice::ReadOnly) ? QJsonDocument::fromJson(configFile.readAll()).object() : QJsonObject();
    QUrl url(config["server"].toString());
    const QString screen = config["screen"].toString();
    if (!QStringList{"http", "https"}.contains(url.scheme()) || screen.isEmpty()) {
        qCritical().noquote() << "config.json needs \"server\" (http:// or https://) and \"screen\", got" << QJsonDocument(config).toJson(QJsonDocument::Compact);
        return 2;
    }
    url.setScheme(url.scheme() == "https" ? "wss" : "ws");
    url.setPath(url.path().chopped(url.path().endsWith('/')) + "/v1/screens/" + screen + "/device");

    const QDir fontDir(QString(DIR) + "fonts");
    QStringList fonts;
    for (const QString &name : fontDir.entryList({"*.ttf", "*.otf", "*.ttc"}, QDir::Files, QDir::Name)) {
        fonts.append(fontDir.filePath(name));
        QFontDatabase::addApplicationFont(fontDir.filePath(name));
    }
    const QJsonObject init = parseJson(sc_init(fonts.join('\n').toUtf8().constData()));
    qInfo().noquote() << "sc_init" << fonts.join(", ") << QJsonDocument(init).toJson(QJsonDocument::Compact);
    if (!init["ok"].toBool())
        return 2;

    qmlRegisterType<PageView>("ScreenCore", 1, 0, "PageView");
    QQmlApplicationEngine engine;
    QObject::connect(&engine, &QQmlApplicationEngine::objectCreationFailed, &app, [] { QCoreApplication::exit(1); }, Qt::QueuedConnection);
    engine.loadFromModule("rmscreen", "Main");
    PageView *page = engine.rootObjects().value(0)->findChild<PageView *>();
    if (!page)
        return 1;
    page->connection = "连接中…";

    // The standby page, shown while there is no page in the history: standby.html with
    // {{state}} and {{time}} filled in, drawn like any page. It is not part of the history.
    QFile standbyFile(QString(DIR) + "standby.html");
    const QString standby = standbyFile.open(QIODevice::ReadOnly) ? QString::fromUtf8(standbyFile.readAll()) : QString();
    if (standby.isEmpty())
        qWarning().noquote() << "no" << standbyFile.fileName() << "- the standby page is blank";
    bool online = false;
    // From the power button until the system wakes up: the status bar keeps saying 已息屏.
    bool asleep = false;
    const auto showStandby = [&] {
        const QString state = online ? "已连接，等待页面" : "正在连接…";
        page->show(QJsonValue(), QString(standby).replace("{{state}}", state).replace("{{time}}", QTime::currentTime().toString("HH:mm")).toUtf8());
    };

    History history(QString(DIR) + "history");
    const auto updatePosition = [&] {
        page->position = history.entries.size() > 1 ? QString("第 %1/%2 份").arg(history.current + 1).arg(history.entries.size()) : QString();
        emit page->statusChanged();
    };
    // Shows page i of the history where it was left: same screen, same control values.
    const auto open = [&](int i) {
        const History::Entry &e = history.entries[i];
        const QJsonObject shown = page->show(e.id, history.html(i), e.meta["values"].toObject(), e.meta["screen"].toInt());
        if (!shown["ok"].toBool())
            qWarning().noquote() << "history page" << e.id << "failed:" << shown["error"].toString();
        history.setCurrent(i);
        updatePosition();
    };
    if (history.current >= 0)
        open(history.current);
    else
        showStandby();
    // The standby clock: redrawn at the start of every minute while the standby page is up.
    QTimer clock;
    clock.setSingleShot(true);
    clock.callOnTimeout([&] {
        if (history.entries.isEmpty())
            showStandby();
        clock.start(60000 - QTime::currentTime().msecsSinceStartOfDay() % 60000);
    });
    clock.start(60000 - QTime::currentTime().msecsSinceStartOfDay() % 60000);

    Link link(url, [page] { return page->pageId; });
    QObject::connect(&link, &Link::connectedChanged, page, [&] {
        online = link.connected();
        if (asleep)
            return;
        page->connection = online ? "已连接" : "连接中…";
        emit page->statusChanged();
        if (history.entries.isEmpty())
            showStandby();
    });
    QObject::connect(page, &PageView::tapped, &link, [&](const QJsonObject &event, const QJsonObject &values) {
        link.sendEvent(event);
        const int i = history.find(event["page_id"].toString());
        if (i >= 0)
            history.update(i, "values", values);
    });
    QObject::connect(page, &PageView::turned, page, [&] {
        if (history.current >= 0 && page->pageId == history.entries[history.current].id)
            history.update(history.current, "screen", page->screen());
    });
    QObject::connect(page, &PageView::browse, page, [&](int by) {
        const int to = qBound(0, history.current + by, int(history.entries.size()) - 1);
        if (!history.entries.isEmpty() && to != history.current)
            open(to);
    });
    QObject::connect(&link, &Link::message, page, [&](const QJsonObject &m) {
        const QString type = m["type"].toString();
        if (type == "page") {
            const QString id = m["id"].toString();
            // Already here (the Server sends its current page again when the hello named another
            // one, e.g. while an older page was being read): confirm it without moving.
            const int known = history.find(id);
            if (known >= 0) {
                const QJsonObject &meta = history.entries[known].meta;
                link.send({{"type", "displayed"}, {"id", id}, {"screens", meta["screens"]}, {"truncated", meta["truncated"]}});
                return;
            }
            const QByteArray html = m["html"].toString().toUtf8();
            const QJsonObject shown = page->show(id, html, {}, 0, [&link, id](const QJsonObject &r) {
                link.send({{"type", "displayed"}, {"id", id}, {"screens", r["screens"]}, {"truncated", r["truncated"]}});
            });
            if (shown["ok"].toBool()) {
                history.add(id, html, {{"title", m["title"]}, {"received", QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs)}, {"screen", 0}, {"screens", shown["screens"]}, {"truncated", shown["truncated"]}, {"values", QJsonObject()}});
                updatePosition();
                return;
            }
            qWarning().noquote() << "page" << id << "failed:" << shown["error"].toString();
            link.send({{"type", "page_error"}, {"id", id}, {"message", "排版失败：" + shown["error"].toString()}});
            if (history.current >= 0)
                open(history.current);
            else
                showStandby();
        } else if (type == "status") {
            page->statusText = m["text"].toString();
            emit page->statusChanged();
        } else if (type == "screenshot") {
            const QByteArray png = page->screenshot();
            link.send({{"type", "screenshot"}, {"request_id", m["request_id"]}, {"bytes", png.size()}});
            link.sendBinary(png);
        }
    });

    // The power button: the screen says so, the connection is closed, the system sleeps; on
    // waking everything is drawn again and the connection comes back.
    Power power;
    QObject::connect(&power, &Power::pressed, page, [&] {
        asleep = true;
        page->connection = "已息屏";
        emit page->statusChanged();
        // frameSwapped only means the engine has the frame; give the panel time to show it.
        QTimer::singleShot(3000, page, [&] {
            link.pause();
            power.suspend();
        });
    });
    QObject::connect(&power, &Power::woke, page, [&] {
        asleep = false;
        page->connection = "连接中…";
        emit page->statusChanged();
        if (history.entries.isEmpty())
            showStandby();
        else
            page->update();
        link.resume();
    });

    QTcpServer debug;
    if (qEnvironmentVariableIsSet("RMSCREEN_DEBUG_PORT")) {
        if (!debug.listen(QHostAddress::LocalHost, qEnvironmentVariableIntValue("RMSCREEN_DEBUG_PORT")))
            qWarning().noquote() << "debug input: cannot listen:" << debug.errorString();
        QQuickWindow *window = page->window();
        const auto mouse = [window](QEvent::Type type, const QPointF &at) {
            QMouseEvent event(type, at, window->mapToGlobal(at), type == QEvent::MouseMove ? Qt::NoButton : Qt::LeftButton, type == QEvent::MouseButtonRelease ? Qt::NoButton : Qt::LeftButton, Qt::NoModifier);
            QCoreApplication::sendEvent(window, &event);
        };
        QObject::connect(&debug, &QTcpServer::newConnection, &debug, [&debug, &power, mouse] {
            while (QTcpSocket *socket = debug.nextPendingConnection()) {
                QObject::connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
                QObject::connect(socket, &QTcpSocket::readyRead, socket, [&debug, &power, socket, mouse] {
                    while (socket->canReadLine()) {
                        const QJsonObject m = QJsonDocument::fromJson(socket->readLine()).object();
                        qInfo().noquote() << "debug input" << QJsonDocument(m).toJson(QJsonDocument::Compact);
                        const QString type = m["type"].toString();
                        if (type == "tap") {
                            const QPointF at(m["x"].toDouble(), m["y"].toDouble());
                            mouse(QEvent::MouseButtonPress, at);
                            QTimer::singleShot(m["hold"].toInt(60), &debug, [mouse, at] { mouse(QEvent::MouseButtonRelease, at); });
                        } else if (type == "swipe") {
                            const QPointF from(702, 900), to = from + QPointF(m["dx"].toDouble(), m["dy"].toDouble());
                            mouse(QEvent::MouseButtonPress, from);
                            mouse(QEvent::MouseMove, (from + to) / 2);
                            QTimer::singleShot(60, &debug, [mouse, to] { mouse(QEvent::MouseButtonRelease, to); });
                        } else if (type == "power") {
                            power.press("debug input");
                        }
                        // Answer after the release has gone in, then hang up.
                        QTimer::singleShot(m["hold"].toInt(60) + 20, socket, [socket] {
                            socket->write("ok\n");
                            socket->disconnectFromHost();
                        });
                    }
                });
            }
        });
    }
    return app.exec();
}
