using System;
using System.Collections.Generic;
using System.Linq;
using System.Web.Script.Serialization;

namespace Nassaj
{
    /// <summary>A message that PROTOCOL.md does not allow. Its text never holds a value of the message.</summary>
    internal sealed class ProtocolException : Exception
    {
        public ProtocolException(string message) : base(message) { }
    }

    /// <summary>One message of PROTOCOL.md: a JSON object with a string `type`.</summary>
    internal sealed class Message
    {
        private readonly Dictionary<string, object> fields;

        private Message(Dictionary<string, object> fields) => this.fields = fields;

        public string Type => (string)fields["type"];

        /// <summary>Null when the text is not a message at all.</summary>
        public static Message Parse(string text)
        {
            try
            {
                var fields = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                return fields != null && fields.TryGetValue("type", out var type) && type is string ? new Message(fields) : null;
            }
            catch (Exception error) when (error is ArgumentException || error is InvalidOperationException)
            {
                return null;
            }
        }

        public static string Serialize(object message) => new JavaScriptSerializer().Serialize(message);

        /// <summary>A text field; empty is refused, unless the user may have left it empty.</summary>
        public string Text(string name, bool mayBeEmpty = false) => TextOf(fields, name, mayBeEmpty);

        /// <summary>A text, or null where the message says null.</summary>
        public string TextOrNull(string name) => fields.TryGetValue(name, out var value) && value == null ? null : Text(name);

        public int Port => fields.TryGetValue("port", out var value) && value is int port && port > 0 && port <= 65535
            ? port : throw new ProtocolException(Type + ": port");

        /// <summary>The state of the launcher page: passed on as it is, with a name.</summary>
        public Dictionary<string, object> State
        {
            get
            {
                if (!(fields.TryGetValue("state", out var value) && value is Dictionary<string, object> state)) throw new ProtocolException(Type + ": state");
                TextOf(state, "name", false);
                return state;
            }
        }

        /// <summary>One to three buttons, `id` and `label`.</summary>
        public KeyValuePair<string, string>[] Buttons
        {
            get
            {
                if (!(fields.TryGetValue("buttons", out var value) && value is object[] list && list.Length >= 1 && list.Length <= 3)) throw new ProtocolException(Type + ": buttons");
                return list.Select(entry => entry is Dictionary<string, object> button
                    ? new KeyValuePair<string, string>(TextOf(button, "id", false), TextOf(button, "label", false))
                    : throw new ProtocolException(Type + ": buttons")).ToArray();
            }
        }

        private string TextOf(Dictionary<string, object> from, string name, bool mayBeEmpty) =>
            from.TryGetValue(name, out var value) && value is string text && (mayBeEmpty || text.Length > 0) ? text : throw new ProtocolException(Type + ": " + name);
    }
}
