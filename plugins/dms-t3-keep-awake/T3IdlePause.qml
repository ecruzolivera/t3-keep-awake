import QtQuick
import qs.Services

// One daemon owns the temporary override, regardless of the number of bars.
Item {
    id: root
    property bool stopped: false
    Component.onDestruction: stopped = true

    Binding {
        target: IdleService
        property: "enabled"
        value: false
        when: !root.stopped && !IdleService.isShellLocked && !IdleService.monitorsOff
        restoreMode: Binding.RestoreBindingOrValue
    }
}
