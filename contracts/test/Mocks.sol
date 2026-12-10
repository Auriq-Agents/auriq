// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
}

contract MockRouter {
    MockToken public immutable token;
    uint256 public received;

    constructor(MockToken token_) {
        token = token_;
    }

    function swapExactETHForTokens(uint256, address[] calldata, address to, uint256) external payable returns (uint256[] memory amounts) {
        received += msg.value;
        token.mint(to, msg.value * 1000);
        amounts = new uint256[](0);
    }

    function sweep(address to) external {
        payable(to).transfer(address(this).balance);
    }
}
