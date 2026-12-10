// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20 {
    function transfer(address to, uint256 value) external returns (bool);
}

/// @title AuriqVault
/// @notice Holds funds for one AI agent and enforces the owner's policy onchain.
///         The agent's session key can only call `execute`. Every call runs the same
///         checks in the same order; the first failure is emitted as `Blocked` with a
///         reason and the call returns without moving anything. In-policy calls are
///         forwarded to the target and emitted as `Executed`.
///         The owner can withdraw, pause, replace the policy and set or revoke the agent.
/// @dev    Order of checks: paused, execute, target, selector, value cap, rolling 24h
///         window, token cap, recipient, expiry.
///         Rolling windows use 24 hourly buckets, so they cannot be reset at midnight.
///         An empty calldata call (plain ETH send) uses selector 0x00000000, which must be
///         allowlisted, and its target must be an allowed recipient.
contract AuriqVault {
    struct Policy {
        bool execute;
        address[] targets;
        bytes4[] selectors;
        uint256 ethPerCall;
        uint256 ethPer24h;
        address[] tokens;
        uint256[] tokenCaps24h;
        address[] recipients;
        uint64 expiry;
        bytes4[] recipientArgSelectors;
        uint8[] recipientArgIndexes;
    }

    struct Bucket {
        uint64 hour;
        uint192 sum;
    }

    bytes4 internal constant TRANSFER = 0xa9059cbb;
    bytes4 internal constant APPROVE = 0x095ea7b3;
    bytes4 internal constant TRANSFER_FROM = 0x23b872dd;

    address public immutable factory;
    address public owner;
    address public agent;
    bool public paused;

    bytes32 public policyHash;
    bool public executeEnabled;
    uint256 public ethPerCall;
    uint256 public ethPer24h;
    uint64 public expiry;

    mapping(address => bool) public isTarget;
    mapping(bytes4 => bool) public isSelector;
    mapping(address => bool) public isRecipient;
    mapping(address => bool) public hasTokenCap;
    mapping(address => uint256) public tokenCap24h;
    mapping(bytes4 => uint8) public recipientArg;

    address[] internal _targets;
    bytes4[] internal _selectors;
    address[] internal _recipients;
    address[] internal _tokens;
    bytes4[] internal _recipientArgSelectors;

    Bucket[24] internal _ethWindow;
    mapping(address => Bucket[24]) internal _tokenWindow;

    uint256 private _lock = 1;

    event Executed(address indexed agent, address indexed target, bytes4 selector, uint256 value);
    event Blocked(address indexed agent, address indexed target, bytes4 selector, uint256 value, bytes32 reason);
    event PolicySet(bytes32 indexed policyHash);
    event AgentSet(address indexed agent);
    event PausedSet(bool paused);
    event OwnerSet(address indexed owner);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier nonReentrant() {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address owner_, address agent_, Policy memory policy) payable {
        require(owner_ != address(0), "zero owner");
        require(agent_ != owner_, "agent is owner");
        factory = msg.sender;
        owner = owner_;
        agent = agent_;
        emit OwnerSet(owner_);
        emit AgentSet(agent_);
        _setPolicy(policy);
    }

    receive() external payable {}

    // ---------------------------------------------------------------- agent

    /// @notice The agent's only power. Returns true if the call was forwarded,
    ///         false if the policy refused it (see the Blocked event for the reason).
    function execute(address target, uint256 value, bytes calldata data)
        external
        nonReentrant
        returns (bool ok, bytes memory result)
    {
        require(msg.sender == agent && agent != address(0), "not agent");
        bytes4 sel = data.length >= 4 ? bytes4(data[:4]) : bytes4(0);

        bytes32 reason = _check(target, value, sel, data);
        if (reason != bytes32(0)) {
            emit Blocked(msg.sender, target, sel, value, reason);
            return (false, "");
        }

        if (value > 0) _add(_ethWindow, value);
        if (hasTokenCap[target]) {
            uint256 amount = _tokenAmount(sel, data);
            if (amount > 0) _add(_tokenWindow[target], amount);
        }

        (ok, result) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
        emit Executed(msg.sender, target, sel, value);
    }

    /// @notice Runs the policy checks without executing. Returns 0 if the call would pass.
    function check(address target, uint256 value, bytes calldata data) external view returns (bytes32) {
        bytes4 sel = data.length >= 4 ? bytes4(data[:4]) : bytes4(0);
        return _check(target, value, sel, data);
    }

    function _check(address target, uint256 value, bytes4 sel, bytes calldata data) internal view returns (bytes32) {
        if (paused) return "paused";
        if (!executeEnabled) return "execute_disabled";
        if (!isTarget[target]) return "target_not_allowlisted";
        if (!isSelector[sel]) return "selector_not_allowlisted";
        if (value > ethPerCall) return "value_cap_exceeded";
        if (value > 0 && _sum(_ethWindow) + value > ethPer24h) return "window_cap_exceeded";

        if (hasTokenCap[target]) {
            uint256 amount = _tokenAmount(sel, data);
            if (amount > 0 && _sum(_tokenWindow[target]) + amount > tokenCap24h[target]) return "token_cap_exceeded";
        }

        if (sel == bytes4(0)) {
            if (!_allowedRecipient(target)) return "recipient_not_allowlisted";
        } else if (sel == APPROVE) {
            if (data.length < 68) return "bad_calldata";
            address spender = _word(data, 0);
            if (!isTarget[spender] && !_allowedRecipient(spender)) return "spender_not_allowlisted";
        } else if (sel == TRANSFER) {
            if (data.length < 68) return "bad_calldata";
            if (!_allowedRecipient(_word(data, 0))) return "recipient_not_allowlisted";
        } else if (sel == TRANSFER_FROM) {
            if (data.length < 100) return "bad_calldata";
            if (!_allowedRecipient(_word(data, 1))) return "recipient_not_allowlisted";
        } else if (recipientArg[sel] != 0) {
            uint256 idx = recipientArg[sel] - 1;
            if (data.length < 4 + 32 * (idx + 1)) return "bad_calldata";
            if (!_allowedRecipient(_word(data, idx))) return "recipient_not_allowlisted";
        }

        if (expiry != 0 && block.timestamp >= expiry) return "expired";
        return bytes32(0);
    }

    function _allowedRecipient(address who) internal view returns (bool) {
        return who == address(this) || isRecipient[who];
    }

    /// @dev Address in the `i`-th static ABI word after the selector.
    function _word(bytes calldata data, uint256 i) internal pure returns (address a) {
        uint256 w = uint256(bytes32(data[4 + 32 * i:36 + 32 * i]));
        a = address(uint160(w));
    }

    function _tokenAmount(bytes4 sel, bytes calldata data) internal pure returns (uint256) {
        if ((sel == TRANSFER || sel == APPROVE) && data.length >= 68) return uint256(bytes32(data[36:68]));
        if (sel == TRANSFER_FROM && data.length >= 100) return uint256(bytes32(data[68:100]));
        return 0;
    }

    // ---------------------------------------------------------------- rolling window

    function _sum(Bucket[24] storage w) internal view returns (uint256 total) {
        uint64 nowHour = uint64(block.timestamp / 1 hours);
        for (uint256 i = 0; i < 24; i++) {
            Bucket storage b = w[i];
            if (b.hour + 24 > nowHour) total += b.sum;
        }
    }

    function _add(Bucket[24] storage w, uint256 amount) internal {
        uint64 nowHour = uint64(block.timestamp / 1 hours);
        Bucket storage b = w[nowHour % 24];
        if (b.hour != nowHour) {
            b.hour = nowHour;
            b.sum = 0;
        }
        require(amount <= type(uint192).max - b.sum, "window overflow");
        b.sum += uint192(amount);
    }

    /// @notice Native value executed in the last 24 hours.
    function spent24h() external view returns (uint256) {
        return _sum(_ethWindow);
    }

    function tokenSpent24h(address token) external view returns (uint256) {
        return _sum(_tokenWindow[token]);
    }

    // ---------------------------------------------------------------- owner

    function setPolicy(Policy calldata policy) external onlyOwner {
        _clearPolicy();
        _setPolicy(policy);
    }

    function setAgent(address agent_) external onlyOwner {
        require(agent_ != owner, "agent is owner");
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setOwner(address owner_) external onlyOwner {
        require(owner_ != address(0), "zero owner");
        require(owner_ != agent, "owner is agent");
        owner = owner_;
        emit OwnerSet(owner_);
    }

    function withdraw(address payable to, uint256 amount) external onlyOwner nonReentrant {
        (bool ok, ) = to.call{value: amount}("");
        require(ok, "send failed");
        emit Withdrawn(address(0), to, amount);
    }

    function withdrawToken(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
        emit Withdrawn(token, to, amount);
    }

    // ---------------------------------------------------------------- views

    function policy()
        external
        view
        returns (
            bool execute_,
            address[] memory targets,
            bytes4[] memory selectors,
            uint256 ethPerCall_,
            uint256 ethPer24h_,
            address[] memory tokens,
            address[] memory recipients,
            uint64 expiry_
        )
    {
        return (executeEnabled, _targets, _selectors, ethPerCall, ethPer24h, _tokens, _recipients, expiry);
    }

    // ---------------------------------------------------------------- internal

    function _setPolicy(Policy memory p) internal {
        require(p.tokens.length == p.tokenCaps24h.length, "token caps length");
        require(p.recipientArgSelectors.length == p.recipientArgIndexes.length, "recipient args length");
        require(p.targets.length <= 32 && p.selectors.length <= 32, "too many entries");
        require(p.recipients.length <= 32 && p.tokens.length <= 16, "too many entries");

        executeEnabled = p.execute;
        ethPerCall = p.ethPerCall;
        ethPer24h = p.ethPer24h;
        expiry = p.expiry;

        for (uint256 i = 0; i < p.targets.length; i++) {
            isTarget[p.targets[i]] = true;
            _targets.push(p.targets[i]);
        }
        for (uint256 i = 0; i < p.selectors.length; i++) {
            isSelector[p.selectors[i]] = true;
            _selectors.push(p.selectors[i]);
        }
        for (uint256 i = 0; i < p.recipients.length; i++) {
            isRecipient[p.recipients[i]] = true;
            _recipients.push(p.recipients[i]);
        }
        for (uint256 i = 0; i < p.tokens.length; i++) {
            hasTokenCap[p.tokens[i]] = true;
            tokenCap24h[p.tokens[i]] = p.tokenCaps24h[i];
            _tokens.push(p.tokens[i]);
        }
        for (uint256 i = 0; i < p.recipientArgSelectors.length; i++) {
            require(p.recipientArgIndexes[i] != 0, "recipient arg is 1-based");
            recipientArg[p.recipientArgSelectors[i]] = p.recipientArgIndexes[i];
            _recipientArgSelectors.push(p.recipientArgSelectors[i]);
        }

        policyHash = keccak256(abi.encode(p));
        emit PolicySet(policyHash);
    }

    function _clearPolicy() internal {
        for (uint256 i = 0; i < _targets.length; i++) isTarget[_targets[i]] = false;
        for (uint256 i = 0; i < _selectors.length; i++) isSelector[_selectors[i]] = false;
        for (uint256 i = 0; i < _recipients.length; i++) isRecipient[_recipients[i]] = false;
        for (uint256 i = 0; i < _tokens.length; i++) {
            hasTokenCap[_tokens[i]] = false;
            tokenCap24h[_tokens[i]] = 0;
        }
        for (uint256 i = 0; i < _recipientArgSelectors.length; i++) recipientArg[_recipientArgSelectors[i]] = 0;
        delete _targets;
        delete _selectors;
        delete _recipients;
        delete _tokens;
        delete _recipientArgSelectors;
    }
}

/// @title AuriqVaultFactory
/// @notice Deploys one AuriqVault per agent. The caller becomes the owner;
///         any ETH sent with `create` funds the new vault.
contract AuriqVaultFactory {
    event VaultCreated(address indexed vault, address indexed owner, address indexed agent, bytes32 policyHash);

    address[] public vaults;
    mapping(address => address[]) internal _byOwner;

    function create(address agent, AuriqVault.Policy calldata policy) external payable returns (address vault) {
        AuriqVault v = new AuriqVault{value: msg.value}(msg.sender, agent, policy);
        vault = address(v);
        vaults.push(vault);
        _byOwner[msg.sender].push(vault);
        emit VaultCreated(vault, msg.sender, agent, v.policyHash());
    }

    function vaultCount() external view returns (uint256) {
        return vaults.length;
    }

    function vaultsOf(address owner) external view returns (address[] memory) {
        return _byOwner[owner];
    }
}
