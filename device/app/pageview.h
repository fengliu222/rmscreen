// Shows one page at a time: the tall image Blitz painted, in screen-high slices, and turns taps on
// it into pressed looks, toggles and events.
//   HTML --Blitz (libscreen_core.a)--> one tall image --QQuickPaintedItem--> official epaper backend
//   touch --hit test in Blitz--> pressed look / toggles repainted in place --> `event`
#pragma once
#include <QBuffer>
#include <QElapsedTimer>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPainter>
#include <QQuickPaintedItem>
#include <QQuickWindow>
#include <QRegularExpression>
#include <QThread>
#include <QTimer>
#include <functional>
#include <vector>

extern "C" {
// libscreen_core.a. Every call answers with a JSON object; the string is valid until the next call.
const char *sc_init(const char *fonts);
const char *sc_load(const unsigned char *html, size_t len, const char *restore);
const char *sc_paint();
const unsigned char *sc_pixels();
const char *sc_press(float x, float y);
const char *sc_tap(float x, float y);
const char *sc_release();
}

inline QJsonObject parseJson(const char *json)
{
    return QJsonDocument::fromJson(QByteArray(json)).object();
}

inline double sinceMs(const QElapsedTimer &t)
{
    return qRound64(t.nsecsElapsed() / 1e5) / 10.0;
}

// What leaves the tablet in an event: no control characters, at most 200 characters.
inline QString clean(QString text)
{
    text.removeIf([](QChar c) { return c.category() == QChar::Other_Control; });
    if (text.size() > 200)
        text.truncate(text[199].isHighSurrogate() ? 199 : 200);
    return text;
}

class PageView : public QQuickPaintedItem
{
    Q_OBJECT
    // The status bar: `status` on the left (connection, the Server's line of text), `where` on
    // the right (which screen of the page, which page of the history).
    Q_PROPERTY(QString status READ status NOTIFY statusChanged)
    Q_PROPERTY(QString where READ where NOTIFY statusChanged)

public:
    static const int W = 1404;
    static const int SCREEN_H = 1800;

    PageView()
    {
        setOpaquePainting(true);
        // The pressed look stays this long after the tap, then the element is repainted as normal.
        unpress.setSingleShot(true);
        unpress.setInterval(1200);
        unpress.callOnTimeout(this, [this] { damage(parseJson(sc_release())); });
        connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *w) {
            if (w)
                connect(w, &QQuickWindow::frameSwapped, this, &PageView::swapped);
        });
    }

    // Set by main: the connection state, the Server's line of status text, "第 m/n 份" or "".
    QString connection, statusText, position;
    // The page on screen (null for a built-in page).
    QJsonValue pageId = QJsonValue::Null;

    QString status() const { return statusText.isEmpty() ? connection : connection + "　" + statusText; }

    QString where() const
    {
        return QString("第 %1/%2 屏").arg(slice + 1).arg(cuts.size()) + (position.isEmpty() ? "" : "　" + position);
    }

    int screen() const { return slice; }

    void paint(QPainter *p) override
    {
        if (QThread::currentThread() != thread())
            qFatal("paint() is not on the GUI thread; the image is not protected against that");
        const int h = sliceHeight();
        if (h > 0)
            p->drawImage(QPoint(0, 0), image, QRect(0, cuts[slice], W, h));
        if (h < SCREEN_H)
            p->fillRect(0, h, W, SCREEN_H - h, Qt::white);
    }

    // Lays out and paints a page and puts it on screen, at `screen` (from 0), with its controls set
    // to `restore` (a `values` object from an earlier event). `id` is null for a built-in page.
    // Answers {"ok": true, "screens", "truncated"} or {"ok": false, "error"}; `onScreen` gets the
    // same answer once the frame is with the epaper engine.
    QJsonObject show(const QJsonValue &id, const QByteArray &html, const QJsonObject &restore = {}, int screen = 0, std::function<void(const QJsonObject &)> onScreen = {})
    {
        QElapsedTimer t;
        t.start();
        unpress.stop();
        const QJsonObject loaded = parseJson(sc_load(reinterpret_cast<const unsigned char *>(html.constData()), html.size(), QJsonDocument(restore).toJson(QJsonDocument::Compact).constData()));
        const QJsonObject painted = loaded["ok"].toBool() ? parseJson(sc_paint()) : loaded;
        if (!painted["ok"].toBool()) {
            image = QImage();
            return {{"ok", false}, {"error", painted["error"]}};
        }
        slice = screen;
        adopt(painted);
        pageId = id;
        update();
        emit statusChanged();
        const QJsonObject result{{"ok", true}, {"screens", cuts.size()}, {"truncated", painted["truncated"]}};
        afterSwap.push_back([=] {
            qInfo().noquote() << "shown" << id.toString("(built-in)") << cuts.size() << "screens in" << sinceMs(t) << "ms";
            if (onScreen)
                onScreen(result);
        });
        return result;
    }

    QByteArray screenshot()
    {
        QByteArray png;
        QBuffer buffer(&png);
        buffer.open(QIODevice::WriteOnly);
        window()->grabWindow().save(&buffer, "PNG");
        return png;
    }

    // Called by the MouseArea over the page, with positions inside this item.
    Q_INVOKABLE void pressed(qreal x, qreal y)
    {
        pressX = x;
        pressY = y;
        if (image.isNull())
            return;
        damage(parseJson(sc_press(x, y + cuts[slice])));
    }

    Q_INVOKABLE void released(qreal x, qreal y)
    {
        if (image.isNull())
            return;
        const qreal dx = x - pressX, dy = y - pressY;
        // Down goes to the page before (older), up to the page after (newer).
        if (qAbs(dy) > 200 && qAbs(dy) > qAbs(dx)) {
            damage(parseJson(sc_release()));
            emit browse(dy > 0 ? -1 : 1);
            return;
        }
        if (qAbs(dx) > 120 && qAbs(dx) > 2 * qAbs(dy)) {
            damage(parseJson(sc_release()));
            turn(dx < 0 ? 1 : -1);
            return;
        }
        const QJsonObject r = parseJson(sc_tap(pressX, pressY + cuts[slice]));
        const QString kind = r["kind"].toString();
        const bool repainted = damage(r);
        if (kind == "none" || kind.isEmpty()) {
            if (pressX < W * 0.15)
                turn(-1);
            else if (pressX > W * 0.85)
                turn(1);
            return;
        }
        if (kind == "action" || kind == "system")
            unpress.start();
        if (pageId.isNull())
            return;
        // A system action goes out as written in the page or not at all: a cut-off link would not
        // match the page any more (protocol/README.md, 系统动作).
        const QJsonObject system = r["system"].toObject();
        const QString target = system["type"] == "open" ? system["href"].toString() : system["name"].toString();
        if (kind == "system"
            && (system["type"] == "open" ? target.isEmpty() || target.toUcs4().size() > 2000 || target.contains(QRegularExpression("\\p{Cc}"))
                                         : !QRegularExpression("^[a-z0-9-]{1,64}$").match(target).hasMatch())) {
            qWarning().noquote() << "not sent: system action" << QJsonDocument(system).toJson(QJsonDocument::Compact).left(300) << "is not valid";
            return;
        }
        QJsonObject values;
        const QJsonObject raw = r["values"].toObject();
        for (auto v = raw.begin(); v != raw.end(); ++v)
            values[clean(v.key())] = v->isString() ? QJsonValue(clean(v->toString())) : *v;
        const QJsonObject event{
            {"type", "event"},
            {"page_id", pageId},
            {"kind", kind == "toggle" ? "change" : kind},
            {"action", kind == "action" ? QJsonValue(clean(r["action"].toString())) : QJsonValue()},
            {"element", clean(r["element"].toString())},
            {"values", values},
            {"system", kind == "system" ? QJsonValue(system) : QJsonValue()},
        };
        // The event leaves once the frame that shows the new state is with the engine.
        if (afterSwap.empty() && !repainted)
            emit tapped(event, raw);
        else
            afterSwap.push_back([=] { emit tapped(event, raw); });
    }

    Q_INVOKABLE void quit(const QString &why)
    {
        qInfo().noquote() << "quit:" << why;
        QCoreApplication::quit();
    }

signals:
    void statusChanged();
    // `values` is the page's control state as the core reported it, for putting back later.
    void tapped(const QJsonObject &event, const QJsonObject &values);
    // A vertical swipe: -1 for the page before, 1 for the page after.
    void browse(int by);
    void turned();

private:
    int sliceHeight() const
    {
        if (image.isNull())
            return 0;
        return qMin(SCREEN_H, (slice + 1 < cuts.size() ? cuts[slice + 1] : image.height()) - cuts[slice]);
    }

    // Takes over the image the core has just painted.
    void adopt(const QJsonObject &painted)
    {
        image = QImage(sc_pixels(), W, painted["height"].toInt(), W * 4, QImage::Format_RGB32);
        cuts.clear();
        for (const auto c : painted["cuts"].toArray())
            cuts.append(c.toInt());
        slice = qMin(slice, int(cuts.size()) - 1);
    }

    // Schedules a redraw of what a core call repainted. Answers whether anything on screen changes.
    bool damage(const QJsonObject &r)
    {
        if (r["full"].toBool()) {
            adopt(r);
            update();
            return true;
        }
        bool any = false;
        for (const auto v : r["rects"].toArray()) {
            const QJsonArray a = v.toArray();
            const QRect rect = QRect(a[0].toInt(), a[1].toInt() - cuts[slice], a[2].toInt(), a[3].toInt()).intersected(QRect(0, 0, W, sliceHeight()));
            if (rect.isEmpty())
                continue;
            update(rect);
            any = true;
        }
        return any;
    }

    void turn(int by)
    {
        const int to = qBound(0, slice + by, int(cuts.size()) - 1);
        if (to == slice)
            return;
        slice = to;
        update();
        emit statusChanged();
        emit turned();
    }

    void swapped()
    {
        // Callbacks may queue more work for the next frame, so take the list first.
        const auto callbacks = std::move(afterSwap);
        afterSwap.clear();
        for (const auto &callback : callbacks)
            callback();
    }

    QImage image;
    QList<int> cuts{0};
    int slice = 0;
    qreal pressX = 0, pressY = 0;
    std::vector<std::function<void()>> afterSwap;
    QTimer unpress;
};
