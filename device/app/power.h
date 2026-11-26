// The power button and system sleep.
//   - reads KEY_POWER from /dev/input/event0 itself (nobody grabs the device: logind sees it too,
//     and logind is told to ignore it). It acts when the key goes down; releases and repeats are
//     not looked at. Presses within 1 s of the last one are dropped, and so is every press from
//     the one that asks to sleep until 3 s after waking: the press that wakes the tablet arrives
//     as a key event too, sometimes before logind says the system woke up (seen on the tablet).
//     Acting on the press, not the release, keeps a long hold on the waking press from counting.
//   - `suspend` asks systemd to sleep; logind's PrepareForSleep(false) signal says it woke up
#pragma once
#include <QDBusConnection>
#include <QElapsedTimer>
#include <QProcess>
#include <QSocketNotifier>
#include <QTimer>
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <linux/input.h>
#include <unistd.h>

class Power : public QObject
{
    Q_OBJECT

public:
    Power()
    {
        // Non-blocking: the loop below reads until the device has nothing more, then returns to
        // the event loop. A blocking read would wait there for the next key and freeze the program.
        key = ::open("/dev/input/event0", O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (key < 0) {
            qWarning().noquote() << "power button: cannot read /dev/input/event0:" << strerror(errno);
        } else {
            notifier = new QSocketNotifier(key, QSocketNotifier::Read, this);
            connect(notifier, &QSocketNotifier::activated, this, [this] {
                input_event ev;
                while (::read(key, &ev, sizeof ev) == sizeof ev)
                    if (ev.type == EV_KEY && ev.code == KEY_POWER && ev.value == 1)
                        press("button");
            });
        }
        if (!QDBusConnection::systemBus().connect("org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", "PrepareForSleep", this, SLOT(prepareForSleep(bool))))
            qWarning() << "power: cannot watch logind's PrepareForSleep";
        lastPress.start();
        awake.start();
    }

    // The button, or the debug input's {"type":"power"}.
    void press(const QString &from)
    {
        if (suspending || lastPress.elapsed() < 1000 || awake.elapsed() < 3000) {
            qInfo().noquote() << "power button (" + from + ") ignored, too soon";
            return;
        }
        lastPress.restart();
        suspending = true;
        qInfo().noquote() << "power button (" + from + ")";
        emit pressed();
    }

    // If the system has not started to sleep 10 s later, it is not going to: carry on as woken.
    // (The timer does not run while the system sleeps.)
    void suspend()
    {
        qInfo() << "asking systemd to suspend";
        sleeping = false;
        QProcess::startDetached("systemctl", {"suspend"});
        QTimer::singleShot(10000, this, [this] {
            if (sleeping)
                return;
            qWarning() << "the system did not go to sleep";
            suspending = false;
            awake.restart();
            emit woke();
        });
    }

signals:
    void pressed();
    void woke();

private slots:
    void prepareForSleep(bool going)
    {
        qInfo() << (going ? "system going to sleep" : "system woke up");
        sleeping = true;
        if (going)
            return;
        suspending = false;
        awake.restart();
        emit woke();
    }

private:
    int key = -1;
    QSocketNotifier *notifier = nullptr;
    QElapsedTimer lastPress, awake;
    bool sleeping = false;
    // From the press that asks to sleep until logind says the system woke up.
    bool suspending = false;
};
