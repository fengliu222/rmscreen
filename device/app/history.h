// The last 10 pages, kept on the tablet so they can be read again, also after a restart.
// /home/root/rmscreen/history/:
//   <id>.html    the page as it arrived
//   <id>.json    {"title", "received", "screen" (the screen last looked at, from 0), "screens",
//                "truncated", "values" (the controls' state, as the last event reported it)}
//   index.json   {"order": [ids, oldest first], "current": id}
// Only the page on screen is laid out and painted; going to another one lays it out again.
#pragma once
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>

class History
{
public:
    static const int KEEP = 10;

    struct Entry
    {
        QString id;
        QJsonObject meta;
    };

    explicit History(const QString &dir) : dir(dir)
    {
        QDir().mkpath(dir);
        const QJsonObject index = read("index.json");
        for (const auto id : index["order"].toArray()) {
            // A page whose files are gone (or were never completely written) is left out.
            const QJsonObject meta = read(id.toString() + ".json");
            if (!meta.isEmpty() && QFile::exists(path(id.toString() + ".html")))
                entries.append({id.toString(), meta});
        }
        current = int(entries.size()) - 1;
        for (int i = 0; i < entries.size(); ++i)
            if (entries[i].id == index["current"].toString())
                current = i;
    }

    QList<Entry> entries;
    // Index into `entries` of the page on screen; -1 when there is none.
    int current = -1;

    int find(const QString &id) const
    {
        for (int i = 0; i < entries.size(); ++i)
            if (entries[i].id == id)
                return i;
        return -1;
    }

    QByteArray html(int i) const
    {
        QFile file(path(entries[i].id + ".html"));
        return file.open(QIODevice::ReadOnly) ? file.readAll() : QByteArray();
    }

    // Adds a page as the newest and makes it the current one; drops the oldest past KEEP.
    void add(const QString &id, const QByteArray &html, const QJsonObject &meta)
    {
        write(id + ".html", html);
        entries.append({id, meta});
        write(id + ".json", QJsonDocument(meta).toJson());
        while (entries.size() > KEEP) {
            const QString old = entries.takeFirst().id;
            QFile::remove(path(old + ".html"));
            QFile::remove(path(old + ".json"));
        }
        current = int(entries.size()) - 1;
        saveIndex();
    }

    void update(int i, const QString &key, const QJsonValue &value)
    {
        entries[i].meta[key] = value;
        write(entries[i].id + ".json", QJsonDocument(entries[i].meta).toJson());
    }

    void setCurrent(int i)
    {
        current = i;
        saveIndex();
    }

private:
    QString path(const QString &name) const { return dir + "/" + name; }

    QJsonObject read(const QString &name) const
    {
        QFile file(path(name));
        return file.open(QIODevice::ReadOnly) ? QJsonDocument::fromJson(file.readAll()).object() : QJsonObject();
    }

    // Replaces the file in one step, so a crash or power loss leaves the old or the new one.
    void write(const QString &name, const QByteArray &data) const
    {
        QSaveFile file(path(name));
        if (!file.open(QIODevice::WriteOnly) || file.write(data) != data.size() || !file.commit())
            qWarning().noquote() << "history: cannot write" << path(name) << file.errorString();
    }

    void saveIndex() const
    {
        QJsonArray order;
        for (const Entry &e : entries)
            order.append(e.id);
        write("index.json", QJsonDocument(QJsonObject{{"order", order}, {"current", current >= 0 ? entries[current].id : QString()}}).toJson());
    }

    QString dir;
};
