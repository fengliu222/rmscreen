import QtQuick
import QtQuick.Window
import ScreenCore

// The page (1404 x 1800, drawn by PageView from the Blitz image) above a 72 px status bar:
// connection and the Server's line of text on the left, screen and page position on the right,
// then the exit block.
Window {
    id: win

    width: Screen.width
    height: Screen.height
    visible: true
    color: "white"

    PageView {
        id: page

        width: 1404
        height: 1800

        MouseArea {
            anchors.fill: parent
            onPressed: mouse => page.pressed(mouse.x, mouse.y)
            onReleased: mouse => page.released(mouse.x, mouse.y)
        }
    }

    Rectangle {
        y: 1800
        width: 1404
        height: 72
        color: "white"

        Rectangle {
            width: parent.width
            height: 3
            color: "black"
        }

        Text {
            x: 24
            y: 3
            width: where.x - x - 30
            height: 69
            verticalAlignment: Text.AlignVCenter
            elide: Text.ElideRight
            font.family: "Noto Sans CJK SC"
            font.pixelSize: 28
            color: "black"
            text: page.status
        }

        Text {
            id: where

            x: exit.x - width - 30
            y: 3
            height: 69
            verticalAlignment: Text.AlignVCenter
            font.family: "Noto Sans CJK SC"
            font.pixelSize: 28
            color: "black"
            text: page.where
        }

        Rectangle {
            id: exit

            x: 1404 - width
            y: 3
            width: 180
            height: 69
            color: "black"

            Text {
                anchors.centerIn: parent
                font.family: "Noto Sans CJK SC"
                font.pixelSize: 30
                font.weight: Font.Medium
                color: "white"
                text: "退出"
            }

            MouseArea {
                anchors.fill: parent
                onPressed: page.quit("exit button")
            }
        }
    }
}
