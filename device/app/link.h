// The connection to the Server: one WebSocket that this program opens and keeps open
// (protocol/README.md, "Server 和设备之间的消息"). Nothing listens on the tablet.
//   - after every connect: `hello` with the page on screen, then the events queued while offline
//   - reconnects after 1, 2, 4, 8, 16, 30, 30... seconds; for the first minute after `resume`
//     (waking up: Wi-Fi takes a while to come back) every 2 seconds
//   - a WebSocket ping every 20 s; 60 s without hearing anything closes the connection
#pragma once
#include <QElapsedTimer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTimer>
#include <QWebSocket>
#include <functional>

class Link : public QObject
{
    Q_OBJECT

public:
    // `pageOnScreen` answers the id of the page being shown (or null) for `hello`.
    Link(const QUrl &url, std::function<QJsonValue()> pageOnScreen)
        : url(url), pageOnScreen(std::move(pageOnScreen))
    {
        connect(&socket, &QWebSocket::connected, this, [this] {
            qInfo().noquote() << "connected to" << this->url.toString();
            failures = 0;
            heard.start();
            send({{"type", "hello"}, {"protocol", 1}, {"width", 1404}, {"height", 1872}, {"page_id", this->pageOnScreen()}});
            while (!queued.isEmpty())
                send(queued.takeFirst());
            emit connectedChanged();
        });
        connect(&socket, &QWebSocket::stateChanged, this, [this](QAbstractSocket::SocketState state) {
            if (state != QAbstractSocket::UnconnectedState)
                return;
            emit connectedChanged();
            if (!retry.isActive() && !paused)
                retry.start(resumed.isValid() && resumed.elapsed() < 60000 ? 2000 : 1000 * QList<int>{1, 2, 4, 8, 16, 30}.value(failures++, 30));
        });
        connect(&socket, &QWebSocket::errorOccurred, this, [this] { qWarning().noquote() << "connection:" << socket.errorString(); });
        connect(&socket, &QWebSocket::textMessageReceived, this, [this](const QString &text) {
            heard.start();
            emit message(QJsonDocument::fromJson(text.toUtf8()).object());
        });
        connect(&socket, &QWebSocket::pong, this, [this] { heard.start(); });
        retry.setSingleShot(true);
        retry.callOnTimeout(this, [this] { socket.open(this->url); });
        ping.setInterval(20000);
        ping.callOnTimeout(this, [this] {
            if (!connected())
                return;
            if (heard.elapsed() > 60000) {
                qWarning() << "nothing heard from the Server for 60 s, reconnecting";
                socket.abort();
                return;
            }
            socket.ping();
        });
        ping.start();
        socket.open(url);
    }

    bool connected() const { return socket.state() == QAbstractSocket::ConnectedState; }

    // Receipts and replies: only worth sending on the connection the request came in on.
    void send(const QJsonObject &message)
    {
        const QByteArray text = QJsonDocument(message).toJson(QJsonDocument::Compact);
        qInfo().noquote() << "send" << text.left(300);
        socket.sendTextMessage(QString::fromUtf8(text));
    }

    void sendBinary(const QByteArray &data) { socket.sendBinaryMessage(data); }

    // Events wait for the connection: at most 50 of them, the oldest dropped first.
    void sendEvent(const QJsonObject &event)
    {
        if (connected())
            return send(event);
        queued.append(event);
        if (queued.size() > 50)
            queued.removeFirst();
        qInfo().noquote() << "queued event," << queued.size() << "waiting for the connection";
    }

    // Closes the connection and stops reconnecting until `resume` (before the system sleeps).
    void pause()
    {
        paused = true;
        retry.stop();
        socket.close();
    }

    void resume()
    {
        paused = false;
        failures = 0;
        resumed.start();
        retry.stop();
        if (socket.state() == QAbstractSocket::UnconnectedState)
            socket.open(url);
    }

signals:
    void connectedChanged();
    void message(const QJsonObject &message);

private:
    QUrl url;
    std::function<QJsonValue()> pageOnScreen;
    QWebSocket socket;
    QTimer retry, ping;
    QElapsedTimer heard, resumed;
    QList<QJsonObject> queued;
    int failures = 0;
    bool paused = false;
};
